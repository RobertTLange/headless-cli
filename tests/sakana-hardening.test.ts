import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runCli } from "../src/cli.ts";
import {
  deriveNativeTranscriptActivity,
  nativeIdFromPath,
  readSafeTranscriptSlice,
  resolveLatestNativeTranscripts,
  resolveNativeTranscript,
} from "../src/native-transcripts.ts";
import {
  extractAgentError,
  extractFinalMessage,
  isTerminalAgentError,
  stripSakanaPragmas,
} from "../src/output.ts";
import { readRun } from "../src/runs.ts";

function writeExecutable(path: string, source: string): void {
  writeFileSync(path, source);
  chmodSync(path, 0o755);
}

test("stripSakanaPragmas preserves code fences, handles nested <!-- in pragmas, and scales linearly", () => {
  const withFence = [
    "Example:",
    "```html",
    '<!--pragma[@std/session-title] {"title":"inside fence"}-->',
    "```",
    '<!--pragma[@std/session-title] {"title":"outside fence"}-->',
  ].join("\n");
  assert.equal(
    stripSakanaPragmas(withFence),
    ["Example:", "```html", '<!--pragma[@std/session-title] {"title":"inside fence"}-->', "```"].join("\n"),
  );

  assert.equal(
    stripSakanaPragmas('Done.\n<!--pragma[@std/session-title] {"title":"fix <!-- parser"}-->'),
    "Done.",
  );

  // Linear-time guard against repeated unclosed comment openers.
  const pathological = `${"<!--".repeat(25_000)}-->`;
  const started = Date.now();
  assert.equal(stripSakanaPragmas(pathological), pathological);
  assert.ok(Date.now() - started < 1000, "stripSakanaPragmas took too long on repeated unclosed <!--");
});

test("Sakana output extraction preserves earlier message over pragma-only tail and surfaces terminal turn failures", () => {
  const pragmaTailTrace = [
    JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "Real answer" } }),
    JSON.stringify({
      type: "item.completed",
      item: { id: "item_1", type: "agent_message", text: '<!--pragma[@std/session-title] {"title":"Title"}-->' },
    }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }),
  ].join("\n");
  assert.equal(extractFinalMessage("sakana", pragmaTailTrace), "Real answer");
  assert.equal(isTerminalAgentError("sakana", pragmaTailTrace), false);

  const midTurnFailure = [
    JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "Checking..." } }),
    JSON.stringify({ type: "turn.failed", message: "quota exceeded", error_code: "llm.http.429" }),
    JSON.stringify({ type: "token_usage", total_input_tokens: 10 }),
  ].join("\n");
  assert.equal(isTerminalAgentError("sakana", midTurnFailure), true);
  assert.equal(extractFinalMessage("sakana", midTurnFailure), "");
  assert.equal(extractAgentError("sakana", midTurnFailure), "sakana error: turn.failed: quota exceeded");

  const errorCodeOnly = JSON.stringify({ type: "turn_failed", error_code: "llm.http.503" });
  assert.equal(isTerminalAgentError("sakana", errorCodeOnly), true);
  assert.equal(extractAgentError("sakana", errorCodeOnly), "sakana error: turn_failed: llm.http.503");

  const stringError = JSON.stringify({ type: "turn.failed", error: "upstream timeout" });
  assert.equal(extractAgentError("sakana", stringError), "sakana error: turn.failed: upstream timeout");
});

test("Sakana activity handles unmatched tool failure, omits undefined message key, and resets across turns", () => {
  const dir = mkdtempSync(join(tmpdir(), "headless-sakana-activity-"));
  try {
    const workDir = realpathSync(dir);
    const sessionsDir = join(workDir, ".sakana", "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const nowMs = 1_795_543_200_000;

    // Assistant text + tool_calls keeps running and does not emit an enumerable undefined message key.
    const mixedPath = join(sessionsDir, "mixed.jsonl");
    writeFileSync(
      mixedPath,
      [
        JSON.stringify({ type: "message", ts: nowMs, role: "user", content: "inspect" }),
        JSON.stringify({
          type: "message",
          ts: nowMs + 1000,
          role: "assistant",
          content: "Running bash now",
          tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: "{}" } }],
        }),
      ].join("\n") + "\n",
    );
    const mixedActivity = deriveNativeTranscriptActivity("sakana", resolveNativeTranscript("sakana", "mixed", workDir, {}), {
      nowMs: nowMs + 2000,
    });
    assert.equal(mixedActivity?.status, "running");
    assert.equal(mixedActivity?.reason, "pending_tool_use_fresh");
    assert.equal(Object.prototype.hasOwnProperty.call(mixedActivity, "message"), false);

    // Mid-tool turn_failed must report terminal_failed even with unmatched tool_use and error_code-only payload.
    const failedToolPath = join(sessionsDir, "failedtool.jsonl");
    writeFileSync(
      failedToolPath,
      [
        JSON.stringify({ type: "message", ts: nowMs, role: "user", content: "inspect" }),
        JSON.stringify({
          type: "message",
          ts: nowMs + 1000,
          role: "assistant",
          content: "Working...",
          tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: "{}" } }],
        }),
        JSON.stringify({ type: "turn_failed", ts: nowMs + 2000, error_code: "llm.http.500" }),
        JSON.stringify({ type: "token_usage", ts: nowMs + 2001, total_input_tokens: 100 }),
      ].join("\n") + "\n",
    );
    const failedActivity = deriveNativeTranscriptActivity("sakana", resolveNativeTranscript("sakana", "failedtool", workDir, {}), {
      nowMs: nowMs + 3000,
    });
    assert.equal(failedActivity?.status, "idle");
    assert.equal(failedActivity?.reason, "terminal_failed");
    assert.equal(failedActivity?.message, "llm.http.500");

    // Multi-turn transcript: second user turn resets terminal_done to running.
    const multiPath = join(sessionsDir, "multiturn.jsonl");
    writeFileSync(
      multiPath,
      [
        JSON.stringify({ type: "message", ts: nowMs, role: "user", content: "turn 1" }),
        JSON.stringify({ type: "message", ts: nowMs + 1000, role: "assistant", content: "done 1" }),
        JSON.stringify({ type: "message", ts: nowMs + 2000, role: "user", content: "turn 2" }),
      ].join("\n") + "\n",
    );
    const multiActivity = deriveNativeTranscriptActivity("sakana", resolveNativeTranscript("sakana", "multiturn", workDir, {}), {
      nowMs: nowMs + 3000,
    });
    assert.equal(multiActivity?.status, "running");
    assert.equal(multiActivity?.reason, "recent_activity_fresh");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Sakana transcript discovery supports Windows paths, ignores nested subdirs, and rejects symlink reads", () => {
  assert.equal(nativeIdFromPath("sakana", "C:\\repo\\.sakana\\sessions\\1797328201352-0937b17b.jsonl"), "1797328201352-0937b17b");
  assert.equal(nativeIdFromPath("sakana", "C:\\repo\\.sakana\\sessions\\1797328201352-0937b17b.events.jsonl"), undefined);

  const dir = mkdtempSync(join(tmpdir(), "headless-sakana-paths-"));
  try {
    const workDir = realpathSync(dir);
    const sessionsDir = join(workDir, ".sakana", "sessions");
    const nestedDir = join(sessionsDir, "nested");
    const outsideDir = join(workDir, "outside");
    mkdirSync(nestedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    writeFileSync(join(nestedDir, "nested-id.jsonl"), '{"type":"message","role":"assistant","content":"nested"}\n');
    writeFileSync(join(outsideDir, "secret.jsonl"), '{"type":"message","role":"assistant","content":"secret"}\n');
    const symlinkFile = join(sessionsDir, "linked.jsonl");
    symlinkSync(join(outsideDir, "secret.jsonl"), symlinkFile);

    assert.deepEqual(resolveLatestNativeTranscripts("sakana", workDir, {}), []);
    assert.equal(readSafeTranscriptSlice({ kind: "jsonl", path: symlinkFile }), "");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("CLI --tmux --wait fails non-zero on Sakana turn_failed, handles leading-dash prompts, and wraps pre-existing tmux server env", async () => {
  const dir = mkdtempSync(join(tmpdir(), "headless-sakana-tmux-"));
  try {
    const home = join(dir, "home");
    const binDir = join(dir, "bin");
    const workDir = realpathSync(dir);
    const runDir = join(dir, "runs");
    const captureFile = join(dir, "tmux-calls.jsonl");
    mkdirSync(home, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(workDir, ".sakana", "sessions"), { recursive: true });

    writeExecutable(
      join(binDir, "tmux"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "show-environment" && args[1] === "-g") {
  process.stdout.write("HOME=/tmp\\n");
  process.exit(0);
}
fs.appendFileSync(process.env.HEADLESS_TMUX_CAPTURE, JSON.stringify(args) + "\\n");
if (args[0] === "has-session") process.exit(0);
if (args[0] === "kill-session") process.exit(0);
if (args[0] === "new-session") {
  const transcript = path.join(process.env.HEADLESS_TEST_WORKDIR, ".sakana", "sessions", "1797328999000-fail1234.jsonl");
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: "message", ts: Date.now(), role: "user", content: "hi" }),
    JSON.stringify({ type: "turn_failed", ts: Date.now() + 1, message: "api error 404: model not found", error_code: "llm.http.404" }),
  ].join("\\n") + "\\n");
}
process.exit(0);
`,
    );

    const env = {
      HOME: home,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      SAKANA_API_KEY: "sk-super-secret",
      SAKANA_BASE_URL: "https://api.sakana.example/v1",
      HEADLESS_RUN_DIR: runDir,
      HEADLESS_TMUX_CAPTURE: captureFile,
      HEADLESS_TEST_WORKDIR: workDir,
      HEADLESS_TMUX_SAKANA_WAKE_DELAY_MS: "0",
      HEADLESS_TMUX_SAKANA_PASTE_DELAY_MS: "0",
      HEADLESS_TMUX_SAKANA_SUBMIT_DELAY_MS: "0",
      HEADLESS_TMUX_WAIT_INTERVAL_MS: "10",
    };

    // --print-command must never include secret values even when a tmux server is running.
    const printStdout: string[] = [];
    assert.equal(
      await runCli(["sakana", "--work-dir", workDir, "--prompt", "-w review diff", "--tmux", "--print-command"], {
        env,
        stdout: (text) => printStdout.push(text),
      }),
      0,
    );
    assert.doesNotMatch(printStdout.join(""), /sk-super-secret/);
    assert.match(printStdout.join(""), /tmux set-buffer -b headless-sakana-\d+-prompt -- '-w review diff'/);

    // Live --tmux --wait with turn_failed exits non-zero, does not print error to stdout, and marks run node failed.
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(
      [
        "sakana",
        "--work-dir",
        workDir,
        "--run",
        "sakana-fail-run",
        "--role",
        "worker",
        "--coordination",
        "tmux",
        "--prompt",
        "-w check status",
        "--tmux",
        "--wait",
        "--delete",
        "--timeout",
        "5",
      ],
      {
        env,
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text),
      },
    );
    assert.equal(code, 2);
    assert.equal(stdout.join(""), "");
    assert.match(stderr.join(""), /sakana error: api error 404: model not found/);
    assert.equal(readRun(env, "sakana-fail-run")?.nodes.worker?.status, "failed");

    const calls = readFileSync(captureFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    const newSession = calls.find((call) => call[0] === "new-session");
    assert.ok(newSession);
    // Wrapped with ephemeral env loader when running tmux server lacked SAKANA_API_KEY, without leaking secret on argv.
    assert.match(newSession[6] ?? "", /headless-tmux-env/);
    assert.doesNotMatch(newSession[6] ?? "", /sk-super-secret/);
    const setBuffer = calls.find((call) => call[0] === "set-buffer");
    assert.ok(setBuffer);
    assert.equal(setBuffer[3], "--");
    assert.match(setBuffer[4] ?? "", /-w check status/);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("CLI --exec-wrapper forwards Sakana stdin prompt and one-shot failing trace returns non-zero", async () => {
  const dir = mkdtempSync(join(tmpdir(), "headless-sakana-wrap-"));
  try {
    const home = join(dir, "home");
    const binDir = join(dir, "bin");
    mkdirSync(home, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeExecutable(
      join(binDir, "sakana"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const prompt = fs.readFileSync(0, "utf8").trim();
if (prompt === "fail-mid-turn") {
  console.log(JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "partial" } }));
  console.log(JSON.stringify({ type: "turn.failed", error: { message: "context overflow" } }));
  process.exit(1);
}
console.log(JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "wrapped:" + process.env.WRAP_TAG + ":" + prompt } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
`,
    );

    const env = { HOME: home, PATH: `${binDir}:${process.env.PATH ?? ""}` };
    const out: string[] = [];
    assert.equal(
      await runCli(["sakana", "--exec-wrapper", "env WRAP_TAG=ok", "--prompt", "hello"], {
        env,
        stdout: (text) => out.push(text),
      }),
      0,
    );
    assert.equal(out.join("").trim(), "wrapped:ok:hello");

    const failStdout: string[] = [];
    const failStderr: string[] = [];
    const failCode = await runCli(["sakana", "--prompt", "fail-mid-turn"], {
      env,
      stdout: (text) => failStdout.push(text),
      stderr: (text) => failStderr.push(text),
    });
    assert.equal(failCode, 1);
    assert.equal(failStdout.join(""), "");
    assert.match(failStderr.join(""), /sakana error: turn\.failed: context overflow/);

    const sdkFailStdout: string[] = [];
    const sdkFailCode = await runCli(["sakana", "--prompt", "fail-mid-turn", "--sdk-format", "json"], {
      env,
      stdout: (text) => sdkFailStdout.push(text),
    });
    assert.equal(sdkFailCode, 1);
    const envelope = JSON.parse(sdkFailStdout.join("")) as { type: string; error?: { message: string } };
    assert.equal(envelope.type, "error");
    assert.match(envelope.error?.message ?? "", /context overflow/);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
