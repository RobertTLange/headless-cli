import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildAgentCommand,
  buildInteractiveAgentCommand,
  buildInteractiveOpencodeRun,
} from "../src/agents.ts";
import { runCli } from "../src/cli.ts";
import {
  extractAgentError,
  extractFinalMessage,
  extractNativeSessionId,
  extractUsageSummary,
} from "../src/output.ts";
import {
  detectOpencodeMajorVersion,
  formatOpencodeModel,
  parseConfiguredOpencodeVersion,
  parseOpencodeMajorVersion,
} from "../src/opencode-version.ts";

function writeExecutable(path: string, source: string): void {
  writeFileSync(path, source);
  chmodSync(path, 0o755);
}

test("OpenCode version parser handles v1, v2, noisy startup lines, and env overrides", () => {
  assert.equal(parseOpencodeMajorVersion("1.14.25\n"), 1);
  assert.equal(parseOpencodeMajorVersion("v2.5.1\n"), 2);
  assert.equal(
    parseOpencodeMajorVersion("warn: startup\nhttps://example.test/bun-v1.3.11.zip\n2.4.6\n"),
    2,
  );
  assert.equal(
    parseOpencodeMajorVersion("warn: startup\nhttps://example.test/bun-v2.0.0.zip\n1.14.25\n"),
    1,
  );
  assert.equal(parseOpencodeMajorVersion("no version here"), undefined);

  assert.equal(parseConfiguredOpencodeVersion(undefined), undefined);
  assert.equal(parseConfiguredOpencodeVersion(""), undefined);
  assert.equal(parseConfiguredOpencodeVersion("1"), 1);
  assert.equal(parseConfiguredOpencodeVersion("v1"), 1);
  assert.equal(parseConfiguredOpencodeVersion("1.14"), 1);
  assert.equal(parseConfiguredOpencodeVersion("2"), 2);
  assert.equal(parseConfiguredOpencodeVersion("v2"), 2);
  assert.equal(parseConfiguredOpencodeVersion("2.5.1"), 2);
  assert.throws(() => parseConfiguredOpencodeVersion("3"), /HEADLESS_OPENCODE_VERSION must be 1 or 2/);
});

test("formatOpencodeModel keeps --variant in v1 and uses provider/model#variant in v2", () => {
  assert.deepEqual(formatOpencodeModel("openai/gpt-5.4", "high", 1), {
    model: "openai/gpt-5.4",
    variant: "high",
  });
  assert.deepEqual(formatOpencodeModel("openai/gpt-5.4", "high", 2), {
    model: "openai/gpt-5.4#high",
  });
  assert.deepEqual(formatOpencodeModel("openai/gpt-5.4#medium", "high", 2), {
    model: "openai/gpt-5.4#medium",
  });
  assert.deepEqual(formatOpencodeModel("openai/gpt-5.4", undefined, 2), {
    model: "openai/gpt-5.4",
  });
});

test("detectOpencodeMajorVersion auto-detects v2 binary, respects override, and skips probe when disabled", () => {
  const dir = mkdtempSync(join(tmpdir(), "headless-opencode-ver-"));
  try {
    const v2Bin = join(dir, "opencode-v2");
    writeExecutable(v2Bin, "#!/bin/sh\necho '2.5.1'\n");
    const v1Bin = join(dir, "opencode-v1");
    writeExecutable(v1Bin, "#!/bin/sh\necho '1.14.25'\n");

    assert.equal(detectOpencodeMajorVersion(v2Bin, { PATH: dir }), 2);
    assert.equal(detectOpencodeMajorVersion(v1Bin, { PATH: dir }), 1);
    assert.equal(detectOpencodeMajorVersion(v2Bin, { PATH: dir, HEADLESS_OPENCODE_VERSION: "1" }), 1);
    assert.equal(detectOpencodeMajorVersion(v1Bin, { PATH: dir, HEADLESS_OPENCODE_VERSION: "2" }), 2);
    assert.equal(detectOpencodeMajorVersion(v2Bin, { PATH: dir }, { probeBinary: false }), 1);
    assert.equal(
      detectOpencodeMajorVersion(v2Bin, { PATH: dir, HEADLESS_OPENCODE_VERSION: "2" }, { probeBinary: false }),
      2,
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("OpenCode v2 command builders use #variant, --auto, --standalone read-only permissions, and no --interactive", () => {
  const v2Env = { HEADLESS_OPENCODE_VERSION: "2" };

  const yolo = buildAgentCommand(
    "opencode",
    { prompt: "hello", model: "openai/gpt-5.4", reasoningEffort: "high", allow: "yolo", sessionMode: "new", sessionAlias: "eval-1" },
    v2Env,
  );
  assert.deepEqual(yolo, {
    command: "opencode",
    args: ["run", "--format", "json", "--model", "openai/gpt-5.4#high", "--auto", "--title", "eval-1", "hello"],
  });

  const readOnly = buildAgentCommand(
    "opencode",
    { prompt: "inspect", model: "openai/gpt-5.4", allow: "read-only" },
    v2Env,
  );
  assert.deepEqual(readOnly.args, [
    "run",
    "--format",
    "json",
    "--standalone",
    "--model",
    "openai/gpt-5.4",
    "inspect",
  ]);
  const readOnlyConfig = JSON.parse(readOnly.env?.OPENCODE_CONFIG_CONTENT ?? "{}") as {
    permissions?: Array<{ action: string; resource: string; effect: string }>;
  };
  assert.ok(Array.isArray(readOnlyConfig.permissions));
  assert.ok(readOnlyConfig.permissions?.some((rule) => rule.action === "shell" && rule.effect === "deny"));
  assert.ok(readOnlyConfig.permissions?.some((rule) => rule.action === "edit" && rule.effect === "deny"));
  assert.ok(readOnlyConfig.permissions?.some((rule) => rule.action === "subagent" && rule.effect === "deny"));
  assert.ok(readOnlyConfig.permissions?.some((rule) => rule.action === "read" && rule.effect === "allow"));

  // Interactive root command in v2 does not accept --model; it passes model via OPENCODE_CONFIG_CONTENT with --standalone.
  const interactive = buildInteractiveAgentCommand(
    "opencode",
    { prompt: "hi", model: "openai/gpt-5.4", reasoningEffort: "medium", allow: "yolo" },
    v2Env,
  );
  assert.deepEqual(interactive.args, ["--standalone", "--auto"]);
  assert.deepEqual(JSON.parse(interactive.env?.OPENCODE_CONFIG_CONTENT ?? "{}"), {
    model: "openai/gpt-5.4#medium",
  });

  // Interactive wait run in v2 uses `opencode run` without removed `--interactive` flag.
  const interactiveRun = buildInteractiveOpencodeRun(
    { prompt: "hi", model: "openai/gpt-5.4", reasoningEffort: "high", sessionMode: "new", sessionTitle: "tag-1" },
    v2Env,
  );
  assert.deepEqual(interactiveRun, {
    command: "opencode",
    args: ["run", "--model", "openai/gpt-5.4#high", "--auto", "--title", "tag-1", "hi"],
  });
});

test("CLI auto-detects installed OpenCode v2 binary for headless, tmux, and Docker fallback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "headless-opencode-v2-cli-"));
  try {
    const binDir = join(dir, "bin");
    mkdirSync(binDir);
    writeExecutable(join(binDir, "opencode"), "#!/bin/sh\necho '2.5.1'\n");
    const env = { HOME: dir, PATH: `${binDir}:${process.env.PATH ?? ""}` };

    const headlessOut: string[] = [];
    assert.equal(
      await runCli(
        ["opencode", "--model", "openai/gpt-5.4", "--reasoning-effort", "high", "--prompt", "hi", "--print-command"],
        { env, stdout: (t) => headlessOut.push(t) },
      ),
      0,
    );
    assert.equal(
      headlessOut.join(""),
      "opencode run --format json --model 'openai/gpt-5.4#high' --auto hi\n",
    );

    // Tmux mode in v2 supports reasoning effort without printing an unsupported warning.
    const tmuxOut: string[] = [];
    const tmuxErr: string[] = [];
    assert.equal(
      await runCli(
        ["opencode", "--tmux", "--reasoning-effort", "high", "--prompt", "hi", "--print-command"],
        { env, stdout: (t) => tmuxOut.push(t), stderr: (t) => tmuxErr.push(t) },
      ),
      0,
    );
    assert.equal(tmuxErr.join(""), "");
    assert.match(tmuxOut.join(""), /OPENCODE_CONFIG_CONTENT=/);
    assert.match(tmuxOut.join(""), /opencode --standalone --auto/);

    // Docker does not probe the host binary, staying on v1 unless HEADLESS_OPENCODE_VERSION=2 is explicit.
    const dockerOut: string[] = [];
    assert.equal(
      await runCli(
        ["opencode", "--docker", "--reasoning-effort", "high", "--prompt", "hi", "--print-command"],
        { env, stdout: (t) => dockerOut.push(t) },
      ),
      0,
    );
    assert.match(dockerOut.join(""), /--variant high --dangerously-skip-permissions/);

    // Invalid HEADLESS_OPENCODE_VERSION fails cleanly with exit code 2.
    const badErr: string[] = [];
    assert.equal(
      await runCli(["opencode", "--prompt", "hi", "--print-command"], {
        env: { ...env, HEADLESS_OPENCODE_VERSION: "9" },
        stderr: (t) => badErr.push(t),
      }),
      2,
    );
    assert.match(badErr.join(""), /HEADLESS_OPENCODE_VERSION must be 1 or 2/);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("OpenCode v2 JSON stream extracts final message, session ID, usage, typed errors, and ignores transient retries", () => {
  const trace = [
    JSON.stringify({
      type: "step_start",
      timestamp: 1000,
      sessionID: "ses_v2_abc",
      part: { id: "prt_1", sessionID: "ses_v2_abc", messageID: "msg_1", type: "step-start" },
    }),
    JSON.stringify({
      type: "retry",
      timestamp: 1001,
      sessionID: "ses_v2_abc",
      messageID: "msg_1",
      attempt: 1,
      nextRetryAt: 2000,
      error: { type: "rate-limit", message: "429 too many requests" },
    }),
    JSON.stringify({
      type: "tool_use",
      timestamp: 1002,
      sessionID: "ses_v2_abc",
      part: {
        partID: "prt_tool",
        sessionID: "ses_v2_abc",
        messageID: "msg_1",
        type: "tool",
        id: "call_1",
        tool: "shell",
        state: { status: "completed", input: { command: "ls" }, output: "ok" },
      },
    }),
    JSON.stringify({
      type: "text",
      timestamp: 1003,
      sessionID: "ses_v2_abc",
      part: {
        id: "prt_text",
        sessionID: "ses_v2_abc",
        messageID: "msg_1",
        type: "text",
        text: "v2 final response",
        time: { start: 1002, end: 1003 },
      },
    }),
    JSON.stringify({
      type: "step_finish",
      timestamp: 1004,
      sessionID: "ses_v2_abc",
      part: {
        id: "prt_fin",
        sessionID: "ses_v2_abc",
        messageID: "msg_1",
        type: "step-finish",
        reason: "stop",
        cost: 0.0125,
        tokens: { input: 100, output: 40, reasoning: 15, cache: { read: 25, write: 5 } },
      },
    }),
  ].join("\n");

  assert.equal(extractFinalMessage("opencode", trace), "v2 final response");
  assert.equal(extractNativeSessionId("opencode", trace), "ses_v2_abc");
  assert.equal(extractAgentError("opencode", trace), "");

  const usage = extractUsageSummary("opencode", trace, { model: "openai/gpt-5.4#high" });
  assert.equal(usage.provider, "openai");
  assert.equal(usage.model, "gpt-5.4");
  assert.equal(usage.inputTokens, 100);
  assert.equal(usage.outputTokens, 40);
  assert.equal(usage.reasoningOutputTokens, 15);
  assert.equal(usage.cacheReadTokens, 25);
  assert.equal(usage.cacheWriteTokens, 5);
  assert.equal(usage.cost?.total, 0.0125);

  const typedErrorTrace = JSON.stringify({
    type: "error",
    timestamp: 2000,
    sessionID: "ses_v2_err",
    error: { type: "provider-auth", message: "Missing OpenAI credential" },
  });
  assert.equal(
    extractAgentError("opencode", typedErrorTrace),
    "opencode error: provider-auth: Missing OpenAI credential",
  );

  const unknownErrorTrace = JSON.stringify({
    type: "error",
    timestamp: 2001,
    sessionID: "ses_v2_err",
    error: { type: "unknown", message: "Server unavailable" },
  });
  assert.equal(
    extractAgentError("opencode", unknownErrorTrace),
    "opencode error: error: Server unavailable",
  );
});
