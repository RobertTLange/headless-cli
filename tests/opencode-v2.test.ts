import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
  deriveNativeTranscriptActivity,
  indexNativeAssistantCompletion,
  nativeTranscriptIncludesText,
  resolveLatestNativeTranscript,
  resolveOpencodeTranscriptByTitle,
} from "../src/native-transcripts.ts";
import { expandOpencodeDirectories, opencodeDatabasePath } from "../src/opencode-db.ts";
import {
  extractAgentError,
  extractFinalMessage,
  extractNativeSessionId,
  extractUsageSummary,
} from "../src/output.ts";
import {
  buildOpencodeVersionProbe,
  detectOpencodeMajorVersion,
  detectOpencodeVersionInfo,
  formatOpencodeModel,
  parseConfiguredOpencodeVersion,
  parseConfiguredOpencodeVersionInfo,
  parseOpencodeMajorVersion,
  parseOpencodeVersionInfo,
  resolveOpencodeExecutable,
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

  assert.deepEqual(parseOpencodeVersionInfo("1.14.25\n"), { major: 1, supportsArchived: false });
  assert.deepEqual(parseOpencodeVersionInfo("2.2.5\n"), { major: 2, supportsArchived: false });
  assert.deepEqual(parseOpencodeVersionInfo("2.2.6\n"), { major: 2, supportsArchived: true });
  assert.deepEqual(parseOpencodeVersionInfo("2.3.0\n"), { major: 2, supportsArchived: true });
  assert.deepEqual(parseConfiguredOpencodeVersionInfo("2"), { major: 2, supportsArchived: true });
  assert.deepEqual(parseConfiguredOpencodeVersionInfo("v2"), { major: 2, supportsArchived: true });
  assert.deepEqual(parseConfiguredOpencodeVersionInfo("2.2"), { major: 2, supportsArchived: false });
  assert.deepEqual(parseConfiguredOpencodeVersionInfo("2.2.5"), { major: 2, supportsArchived: false });
  assert.deepEqual(parseConfiguredOpencodeVersionInfo("2.2.6"), { major: 2, supportsArchived: true });
  assert.deepEqual(parseConfiguredOpencodeVersionInfo("2.5.1"), { major: 2, supportsArchived: true });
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
    // Missing binary still defaults to v1 for dry-run / print-command usage.
    assert.equal(detectOpencodeMajorVersion("definitely-missing-opencode", { PATH: dir }), 1);

    // Installed binary whose --version probe fails, times out, or emits unparseable output fails closed.
    const failingBin = join(dir, "opencode-fail");
    writeExecutable(failingBin, "#!/bin/sh\nexit 1\n");
    assert.throws(
      () => detectOpencodeMajorVersion(failingBin, { PATH: dir }),
      /failed to detect OpenCode version.*exited with code 1.*HEADLESS_OPENCODE_VERSION/,
    );
    assert.equal(detectOpencodeMajorVersion(failingBin, { PATH: dir, HEADLESS_OPENCODE_VERSION: "2" }), 2);

    const slowBin = join(dir, "opencode-slow");
    writeExecutable(slowBin, `#!${process.execPath}\nsetTimeout(() => console.log('2.5.1'), 2000);\n`);
    assert.throws(
      () => detectOpencodeMajorVersion(slowBin, { PATH: dir }, { timeoutMs: 50 }),
      /failed to detect OpenCode version.*timed out after 50ms.*HEADLESS_OPENCODE_VERSION/,
    );

    const weirdBin = join(dir, "opencode-weird");
    writeExecutable(weirdBin, "#!/bin/sh\necho 'opencode custom build'\n");
    assert.throws(
      () => detectOpencodeMajorVersion(weirdBin, { PATH: dir }),
      /could not parse OpenCode version.*HEADLESS_OPENCODE_VERSION/,
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("Windows OpenCode executable resolution, .cmd probe, and forward-slash directory matching", () => {
  const existing = new Set([
    "C:\\Users\\dev\\AppData\\Roaming\\npm\\opencode.CMD",
    "C:\\tools\\opencode.exe",
    "C:\\custom\\oc.cmd",
  ]);
  const exists = (p: string) => existing.has(p);

  assert.equal(
    resolveOpencodeExecutable("opencode", { Path: "C:\\Users\\dev\\AppData\\Roaming\\npm" }, "win32", exists),
    "C:\\Users\\dev\\AppData\\Roaming\\npm\\opencode.CMD",
  );
  assert.equal(
    resolveOpencodeExecutable("opencode.exe", { PATH: "C:\\tools" }, "win32", exists),
    "C:\\tools\\opencode.exe",
  );
  assert.equal(
    resolveOpencodeExecutable("C:\\custom\\oc", { PATHEXT: ".EXE;.cmd" }, "win32", exists),
    "C:\\custom\\oc.cmd",
  );

  assert.deepEqual(
    buildOpencodeVersionProbe("C:\\npm\\opencode.CMD", { ComSpec: "C:\\Windows\\System32\\cmd.exe" }, "win32"),
    { file: "C:\\Windows\\System32\\cmd.exe", args: ["/d", "/c", "C:\\npm\\opencode.CMD", "--version"] },
  );
  assert.deepEqual(
    buildOpencodeVersionProbe("C:\\tools\\opencode.exe", {}, "win32"),
    { file: "C:\\tools\\opencode.exe", args: ["--version"] },
  );
  assert.deepEqual(
    buildOpencodeVersionProbe("/usr/local/bin/opencode", {}, "linux"),
    { file: "/usr/local/bin/opencode", args: ["--version"] },
  );

  assert.deepEqual(expandOpencodeDirectories(["C:\\Users\\dev\\repo", "/posix/repo"]), [
    "C:\\Users\\dev\\repo",
    "C:/Users/dev/repo",
    "/posix/repo",
  ]);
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
    args: ["run", "--standalone", "--format", "json", "--model", "openai/gpt-5.4#high", "--auto", "--title", "eval-1", "hello"],
  });

  const readOnly = buildAgentCommand(
    "opencode",
    { prompt: "inspect", model: "openai/gpt-5.4", allow: "read-only" },
    v2Env,
  );
  assert.deepEqual(readOnly.args, [
    "run",
    "--standalone",
    "--format",
    "json",
    "--model",
    "openai/gpt-5.4",
    "--archived",
    "--title",
    "headless",
    "inspect",
  ]);

  // Resumed v2 runs omit --archived and --title.
  const resumed = buildAgentCommand(
    "opencode",
    { prompt: "continue", model: "openai/gpt-5.4", sessionMode: "resume", sessionId: "ses_abc123" },
    v2Env,
  );
  assert.deepEqual(resumed.args, [
    "run",
    "--standalone",
    "--format",
    "json",
    "--model",
    "openai/gpt-5.4",
    "--auto",
    "--session",
    "ses_abc123",
    "continue",
  ]);
  const readOnlyConfig = JSON.parse(readOnly.env?.OPENCODE_CONFIG_CONTENT ?? "{}") as {
    permissions?: Array<{ action: string; resource: string; effect: string }>;
    policies?: Array<{ action: string; resource: string; effect: string }>;
  };
  assert.ok(Array.isArray(readOnlyConfig.permissions));
  assert.deepEqual(readOnlyConfig.permissions?.[0], { action: "*", resource: "*", effect: "deny" });
  assert.ok(readOnlyConfig.permissions?.some((rule) => rule.action === "read" && rule.resource === "*" && rule.effect === "allow"));
  assert.ok(readOnlyConfig.permissions?.some((rule) => rule.action === "read" && rule.resource === "*.env" && rule.effect === "deny"));
  assert.ok(readOnlyConfig.permissions?.some((rule) => rule.action === "read" && rule.resource === "*.env.*" && rule.effect === "deny"));
  assert.ok(readOnlyConfig.permissions?.some((rule) => rule.action === "read" && rule.resource === "*.env.example" && rule.effect === "allow"));
  assert.ok(readOnlyConfig.permissions?.some((rule) => rule.action === "grep" && rule.effect === "allow"));
  assert.ok(readOnlyConfig.permissions?.some((rule) => rule.action === "glob" && rule.effect === "allow"));
  assert.ok(Array.isArray(readOnlyConfig.policies));
  assert.deepEqual(readOnlyConfig.policies?.[0], { action: "tool.use", resource: "*", effect: "deny" });
  assert.ok(readOnlyConfig.policies?.some((rule) => rule.action === "tool.use" && rule.resource === "read:*" && rule.effect === "allow"));
  assert.ok(readOnlyConfig.policies?.some((rule) => rule.action === "tool.use" && rule.resource === "read:*.env" && rule.effect === "deny"));
  assert.ok(readOnlyConfig.policies?.some((rule) => rule.action === "tool.use" && rule.resource === "read:*.env.*" && rule.effect === "deny"));
  assert.ok(readOnlyConfig.policies?.some((rule) => rule.action === "tool.use" && rule.resource === "read:*.env.example" && rule.effect === "allow"));
  assert.ok(readOnlyConfig.policies?.some((rule) => rule.action === "tool.use" && rule.resource === "grep:*" && rule.effect === "allow"));
  assert.ok(readOnlyConfig.policies?.some((rule) => rule.action === "tool.use" && rule.resource === "glob:*" && rule.effect === "allow"));

  // Interactive v2 read-only combines model, permissions, and tool.use policies in OPENCODE_CONFIG_CONTENT.
  const interactiveReadOnly = buildInteractiveAgentCommand(
    "opencode",
    { prompt: "inspect", model: "openai/gpt-5.4", allow: "read-only" },
    v2Env,
  );
  const interactiveReadOnlyConfig = JSON.parse(interactiveReadOnly.env?.OPENCODE_CONFIG_CONTENT ?? "{}") as {
    model?: string;
    permissions?: Array<{ action: string; resource: string; effect: string }>;
    policies?: Array<{ action: string; resource: string; effect: string }>;
  };
  assert.equal(interactiveReadOnlyConfig.model, "openai/gpt-5.4");
  assert.deepEqual(interactiveReadOnlyConfig.permissions?.[0], { action: "*", resource: "*", effect: "deny" });
  assert.deepEqual(interactiveReadOnlyConfig.policies?.[0], { action: "tool.use", resource: "*", effect: "deny" });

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

  // Interactive wait run in v2 launches the persistent root TUI with pinned ses_ session ID and --prompt.
  const interactiveRun = buildInteractiveOpencodeRun(
    { prompt: "hi", model: "openai/gpt-5.4", reasoningEffort: "high", sessionMode: "new", sessionId: "ses_abc123" },
    v2Env,
  );
  assert.deepEqual(interactiveRun.args, ["--standalone", "--auto", "--session", "ses_abc123", "--prompt", "hi"]);
  assert.deepEqual(JSON.parse(interactiveRun.env?.OPENCODE_CONFIG_CONTENT ?? "{}"), {
    model: "openai/gpt-5.4#high",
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
      "opencode run --standalone --format json --model 'openai/gpt-5.4#high' --auto --archived --title headless hi\n",
    );

    // OpenCode v2.2.0-v2.2.5 uses v2 syntax (--standalone, --auto, #variant) without --archived (added in v2.2.6).
    const earlyV2BinDir = join(dir, "early-v2-bin");
    mkdirSync(earlyV2BinDir);
    writeExecutable(join(earlyV2BinDir, "opencode"), "#!/bin/sh\necho '2.2.5'\n");
    const earlyV2Env = { HOME: dir, PATH: `${earlyV2BinDir}:${process.env.PATH ?? ""}` };
    assert.deepEqual(detectOpencodeVersionInfo("opencode", earlyV2Env), { major: 2, supportsArchived: false });
    const earlyV2Out: string[] = [];
    assert.equal(
      await runCli(
        ["opencode", "--model", "openai/gpt-5.4", "--reasoning-effort", "high", "--prompt", "hi", "--print-command"],
        { env: earlyV2Env, stdout: (t) => earlyV2Out.push(t) },
      ),
      0,
    );
    assert.equal(
      earlyV2Out.join(""),
      "opencode run --standalone --format json --model 'openai/gpt-5.4#high' --auto --title headless hi\n",
    );

    const envPinnedEarlyOut: string[] = [];
    assert.equal(
      await runCli(["opencode", "--prompt", "hi", "--print-command"], {
        env: { ...env, HEADLESS_OPENCODE_VERSION: "2.2.5" },
        stdout: (t) => envPinnedEarlyOut.push(t),
      }),
      0,
    );
    assert.equal(
      envPinnedEarlyOut.join(""),
      "opencode run --standalone --format json --model openai/gpt-5.4 --auto --title headless hi\n",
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

    // --print-command --json includes opencodeVersion (2 locally, 1 for Docker fallback, omitted for other agents).
    const jsonV2Out: string[] = [];
    assert.equal(
      await runCli(["opencode", "--prompt", "hi", "--print-command", "--json"], {
        env,
        stdout: (t) => jsonV2Out.push(t),
      }),
      0,
    );
    assert.equal(JSON.parse(jsonV2Out.join("")).opencodeVersion, 2);

    const jsonDockerOut: string[] = [];
    assert.equal(
      await runCli(["opencode", "--docker", "--prompt", "hi", "--print-command", "--json"], {
        env,
        stdout: (t) => jsonDockerOut.push(t),
      }),
      0,
    );
    assert.equal(JSON.parse(jsonDockerOut.join("")).opencodeVersion, 1);

    const jsonCodexOut: string[] = [];
    assert.equal(
      await runCli(["codex", "--prompt", "hi", "--print-command", "--json"], {
        env,
        stdout: (t) => jsonCodexOut.push(t),
      }),
      0,
    );
    assert.equal("opencodeVersion" in JSON.parse(jsonCodexOut.join("")), false);

    // Broken installed opencode binary fails closed instead of silently falling back to v1.
    const brokenBinDir = join(dir, "broken-bin");
    mkdirSync(brokenBinDir);
    writeExecutable(join(brokenBinDir, "opencode"), "#!/bin/sh\necho 'unparseable'\n");
    const brokenErr: string[] = [];
    assert.equal(
      await runCli(["opencode", "--allow", "read-only", "--prompt", "hi", "--print-command"], {
        env: { HOME: dir, PATH: `${brokenBinDir}:${process.env.PATH ?? ""}` },
        stderr: (t) => brokenErr.push(t),
      }),
      2,
    );
    assert.match(brokenErr.join(""), /could not parse OpenCode version.*HEADLESS_OPENCODE_VERSION/);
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

test("opencodeDatabasePath honors OPENCODE_DB, OPENCODE_DATA_HOME, XDG_DATA_HOME, and HOME", () => {
  assert.equal(opencodeDatabasePath({ HOME: "/home/u" }), "/home/u/.local/share/opencode/opencode.db");
  assert.equal(
    opencodeDatabasePath({ HOME: "/home/u", XDG_DATA_HOME: "/xdg/data" }),
    "/xdg/data/opencode/opencode.db",
  );
  assert.equal(
    opencodeDatabasePath({ HOME: "/home/u", XDG_DATA_HOME: "/xdg/data", OPENCODE_DATA_HOME: "/custom/data" }),
    "/custom/data/opencode.db",
  );
  assert.equal(
    opencodeDatabasePath({ HOME: "/home/u", XDG_DATA_HOME: "/xdg/data", OPENCODE_DB: "opencode-canary.db" }),
    "/xdg/data/opencode/opencode-canary.db",
  );
  assert.equal(
    opencodeDatabasePath({ HOME: "/home/u", OPENCODE_DB: "/var/lib/opencode/custom.db" }),
    "/var/lib/opencode/custom.db",
  );
  assert.equal(opencodeDatabasePath({ HOME: "/home/u", OPENCODE_DB: ":memory:" }), undefined);
});

test(
  "OpenCode v2 SQLite tables (session_v2, session_message, session_part) resolve transcripts, completions, and activity",
  { skip: spawnSync("sqlite3", ["--version"]).status !== 0 },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "headless-opencode-v2-db-"));
    try {
      const workDir = join(dir, "workspace");
      const xdgData = join(dir, "xdg-data");
      const dbDir = join(xdgData, "opencode");
      mkdirSync(workDir, { recursive: true });
      mkdirSync(dbDir, { recursive: true });
      const dbPath = join(dbDir, "opencode.db");
      const now = Date.now();

      const schemaSql = [
        "create table session_v2 (id text primary key, directory text not null, title text, time_created integer not null, time_updated integer not null);",
        "create table session_message (id text primary key, session_id text not null, type text not null, seq integer not null, time_created integer not null, time_updated integer not null, data text not null);",
        "create table session_part (message_id text not null, session_id text not null, ordinal integer not null, type text not null, call_id text, time_created integer not null, time_updated integer not null, data text not null, primary key (message_id, ordinal));",
        `insert into session_v2 values ('ses_v2_running', '${workDir}', 'tag-running', ${now - 1000}, ${now - 500});`,
        `insert into session_message values ('msg_u1', 'ses_v2_running', 'user', 1, ${now - 900}, ${now - 900}, '{"text":"run tests now"}');`,
        `insert into session_message values ('msg_a1', 'ses_v2_running', 'assistant', 2, ${now - 800}, ${now - 500}, '{"agent":"build"}');`,
        `insert into session_part values ('msg_a1', 'ses_v2_running', 0, 'tool', 'call_1', ${now - 700}, ${now - 500}, '{"type":"tool","id":"call_1","name":"shell","state":{"status":"running","input":{"command":"npm test"}}}');`,
        `insert into session_v2 values ('ses_v2_done', '${workDir}', 'tag-done', ${now - 400}, ${now});`,
        `insert into session_message values ('msg_u2', 'ses_v2_done', 'user', 1, ${now - 350}, ${now - 350}, '{"text":"summarize repo"}');`,
        `insert into session_message values ('msg_a2', 'ses_v2_done', 'assistant', 2, ${now - 300}, ${now - 100}, '{"finish":"stop"}');`,
        `insert into session_part values ('msg_a2', 'ses_v2_done', 0, 'tool', 'call_2', ${now - 250}, ${now - 200}, '{"type":"tool","id":"call_2","name":"read","state":{"status":"completed","input":{"path":"README.md"}}}');`,
        `insert into session_part values ('msg_a2', 'ses_v2_done', 1, 'text', null, ${now - 180}, ${now - 150}, '{"type":"text","text":"draft answer"}');`,
        `insert into session_part values ('msg_a2', 'ses_v2_done', 2, 'text', null, ${now - 120}, ${now - 100}, '{"type":"text","text":"v2 final answer","native":{"openai":{"phase":"final_answer"}}}');`,
        `insert into session_message values ('msg_idle', 'ses_v2_done', 'idle', 3, ${now}, ${now}, '{"outcome":"succeeded"}');`,
      ].join("\n");
      const created = spawnSync("sqlite3", [dbPath, schemaSql], { encoding: "utf8" });
      assert.equal(created.status, 0, created.stderr);

      const env = { HOME: dir, XDG_DATA_HOME: xdgData };
      const latest = resolveLatestNativeTranscript("opencode", workDir, env);
      assert.equal(latest?.sessionId, "ses_v2_done");

      const byTitle = resolveOpencodeTranscriptByTitle(workDir, env, "tag-done");
      assert.equal(byTitle?.sessionId, "ses_v2_done");
      assert.equal(indexNativeAssistantCompletion("opencode", byTitle)?.message, "v2 final answer");
      assert.equal(nativeTranscriptIncludesText(byTitle, "summarize repo"), true);
      assert.equal(nativeTranscriptIncludesText(byTitle, "v2 final answer"), true);

      const doneActivity = deriveNativeTranscriptActivity("opencode", byTitle, { nowMs: now + 100 });
      assert.equal(doneActivity.status, "idle");
      assert.equal(doneActivity.reason, "terminal_done");
      assert.equal(doneActivity.message, "v2 final answer");

      const runningTranscript = resolveOpencodeTranscriptByTitle(workDir, env, "tag-running");
      assert.equal(runningTranscript?.sessionId, "ses_v2_running");
      const runningActivity = deriveNativeTranscriptActivity("opencode", runningTranscript, { nowMs: now + 100 });
      assert.equal(runningActivity.status, "running");
      assert.equal(runningActivity.reason, "pending_tool_use_fresh");
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
);

test(
  "OpenCode dual-schema migrated SQLite database supports both v1 and v2 sessions",
  { skip: spawnSync("sqlite3", ["--version"]).status !== 0 },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "headless-opencode-dual-db-"));
    try {
      const workDir = join(dir, "workspace");
      const dbDir = join(dir, ".local", "share", "opencode");
      mkdirSync(workDir, { recursive: true });
      mkdirSync(dbDir, { recursive: true });
      const dbPath = join(dbDir, "opencode.db");
      const now = Date.now();

      const dualSql = [
        "create table session (id text primary key, directory text not null, title text, time_updated integer not null);",
        "create table message (id text primary key, session_id text not null, time_created integer not null, time_updated integer not null, data text not null);",
        "create table part (id text primary key, message_id text not null, session_id text not null, time_created integer not null, time_updated integer not null, data text not null);",
        "create table session_v2 (id text primary key, directory text not null, title text, time_created integer not null, time_updated integer not null);",
        "create table session_message (id text primary key, session_id text not null, type text not null, seq integer not null, time_created integer not null, time_updated integer not null, data text not null);",
        "create table session_part (message_id text not null, session_id text not null, ordinal integer not null, type text not null, call_id text, time_created integer not null, time_updated integer not null, data text not null, primary key (message_id, ordinal));",
        `insert into session values ('ses_v1_old', '${workDir}', 'legacy-tag', ${now - 2000});`,
        `insert into message values ('msg_v1', 'ses_v1_old', ${now - 1900}, ${now - 1900}, '{"role":"assistant"}');`,
        `insert into part values ('prt_v1', 'msg_v1', 'ses_v1_old', ${now - 1800}, ${now - 1800}, '{"type":"text","text":"legacy v1 completion"}');`,
        `insert into session_v2 values ('ses_v2_new', '${workDir}', 'modern-tag', ${now - 500}, ${now});`,
        `insert into session_message values ('msg_v2', 'ses_v2_new', 'assistant', 1, ${now - 200}, ${now}, '{"finish":"stop"}');`,
        `insert into session_part values ('msg_v2', 'ses_v2_new', 0, 'text', null, ${now - 100}, ${now}, '{"type":"text","text":"modern v2 completion"}');`,
      ].join("\n");
      const created = spawnSync("sqlite3", [dbPath, dualSql], { encoding: "utf8" });
      assert.equal(created.status, 0, created.stderr);

      const env = { HOME: dir };
      const latest = resolveLatestNativeTranscript("opencode", workDir, env, {}, { dockerSessionRoot: dir });
      assert.equal(latest?.sessionId, "ses_v2_new");
      assert.equal(indexNativeAssistantCompletion("opencode", latest)?.message, "modern v2 completion");

      const legacy = resolveOpencodeTranscriptByTitle(workDir, env, "legacy-tag");
      assert.equal(legacy?.sessionId, "ses_v1_old");
      assert.equal(indexNativeAssistantCompletion("opencode", legacy)?.message, "legacy v1 completion");
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
);

test(
  "CLI opencode v2 --tmux --wait pins a ses_ ID on the persistent root TUI and captures completion",
  { skip: spawnSync("sqlite3", ["--version"]).status !== 0 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "headless-opencode-v2-tmux-wait-"));
    try {
      const workDir = join(dir, "workspace");
      const binDir = join(dir, "bin");
      const xdgData = join(dir, "xdg-data");
      const dbDir = join(xdgData, "opencode");
      mkdirSync(workDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });
      mkdirSync(dbDir, { recursive: true });
      const dbPath = join(dbDir, "opencode.db");
      const callsPath = join(dir, "tmux-calls.json");

      writeExecutable(join(binDir, "opencode"), "#!/bin/sh\necho '2.5.1'\n");
      writeExecutable(
        join(binDir, "tmux"),
        [
          "#!/usr/bin/env node",
          "const { appendFileSync } = require('node:fs');",
          "const { spawnSync } = require('node:child_process');",
          "const args = process.argv.slice(2);",
          `appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + '\\n');`,
          "if (args[0] === 'has-session') process.exit(1);",
          "if (args[0] === 'new-session') {",
          "  const cmd = args[args.length - 1] || '';",
          "  const match = /--session\\s+(ses_[A-Za-z0-9]+)/.exec(cmd);",
          "  if (match) {",
          "    const sid = match[1];",
          "    const now = Date.now();",
          `    const workDir = ${JSON.stringify(workDir)};`,
          "    const sql = [",
          "      'create table if not exists session_v2 (id text primary key, directory text not null, title text, time_created integer not null, time_updated integer not null);',",
          "      'create table if not exists session_message (id text primary key, session_id text not null, type text not null, seq integer not null, time_created integer not null, time_updated integer not null, data text not null);',",
          "      'create table if not exists session_part (message_id text not null, session_id text not null, ordinal integer not null, type text not null, call_id text, time_created integer not null, time_updated integer not null, data text not null, primary key (message_id, ordinal));',",
          "      `insert into session_v2 values ('${sid}', '${workDir}', 'pinned', ${now}, ${now});`,",
          "      `insert into session_message values ('msg_a', '${sid}', 'assistant', 1, ${now}, ${now}, '{\"finish\":\"stop\"}');`,",
          "      `insert into session_part values ('msg_a', '${sid}', 0, 'text', null, ${now}, ${now}, '{\"type\":\"text\",\"text\":\"v2 pinned tmux answer\"}');`,",
          "      `insert into session_message values ('msg_idle', '${sid}', 'idle', 2, ${now + 1}, ${now + 1}, '{\"outcome\":\"succeeded\"}');`,",
          "    ].join('\\n');",
          `    spawnSync('sqlite3', [${JSON.stringify(dbPath)}, sql], { encoding: 'utf8' });`,
          "  }",
          "  process.exit(0);",
          "}",
          "process.exit(0);",
          "",
        ].join("\n"),
      );

      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runCli(
        ["opencode", "--tmux", "--wait", "--session", "v2wait", "--work-dir", workDir, "--prompt", "hello v2"],
        {
          env: { HOME: dir, XDG_DATA_HOME: xdgData, PATH: `${binDir}:${process.env.PATH ?? ""}` },
          stdout: (t) => stdout.push(t),
          stderr: (t) => stderr.push(t),
        },
      );
      assert.equal(code, 0, stderr.join(""));
      assert.equal(stdout.join(""), "v2 pinned tmux answer\n");
      const calls = (await import("node:fs")).readFileSync(callsPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
      const newSession = calls.find((c) => c[0] === "new-session");
      assert.ok(newSession);
      const launchedCmd = newSession[newSession.length - 1] ?? "";
      assert.match(launchedCmd, /opencode --standalone --auto --session ses_[0-9a-f]+ --prompt 'hello v2'/);
      assert.doesNotMatch(launchedCmd, /opencode run/);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
);

test(
  "OpenCode v2 SQLite handles failed idle outcomes, commentary vs unphased ordering, and native.openai.phase markers",
  { skip: spawnSync("sqlite3", ["--version"]).status !== 0 },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "headless-opencode-v2-edge-db-"));
    try {
      const workDir = join(dir, "workspace");
      const xdgData = join(dir, "xdg-data");
      const dbDir = join(xdgData, "opencode");
      mkdirSync(workDir, { recursive: true });
      mkdirSync(dbDir, { recursive: true });
      const dbPath = join(dbDir, "opencode.db");
      const now = Date.now();

      const sql = [
        "create table session_v2 (id text primary key, directory text not null, title text, time_created integer not null, time_updated integer not null);",
        "create table session_message (id text primary key, session_id text not null, type text not null, seq integer not null, time_created integer not null, time_updated integer not null, data text not null);",
        "create table session_part (message_id text not null, session_id text not null, ordinal integer not null, type text not null, call_id text, time_created integer not null, time_updated integer not null, data text not null, primary key (message_id, ordinal));",
        // Case 1: failed idle turn must NOT be treated as terminal_done
        `insert into session_v2 values ('ses_failed', '${workDir}', 'tag-failed', ${now - 500}, ${now});`,
        `insert into session_message values ('msg_f_a', 'ses_failed', 'assistant', 1, ${now - 400}, ${now - 300}, '{"agent":"build"}');`,
        `insert into session_part values ('msg_f_a', 'ses_failed', 0, 'text', null, ${now - 350}, ${now - 300}, '{"type":"text","text":"stale prior turn"}');`,
        `insert into session_message values ('msg_f_idle', 'ses_failed', 'idle', 2, ${now - 100}, ${now - 100}, '{"outcome":"failed"}');`,
        // Case 2: older 'commentary' phase must NOT outrank newer unphased (NULL) answer
        `insert into session_v2 values ('ses_phase', '${workDir}', 'tag-phase', ${now - 500}, ${now});`,
        `insert into session_message values ('msg_p_1', 'ses_phase', 'assistant', 1, ${now - 400}, ${now - 350}, '{"agent":"build"}');`,
        `insert into session_part values ('msg_p_1', 'ses_phase', 0, 'text', null, ${now - 380}, ${now - 350}, '{"type":"text","text":"early commentary","native":{"openai":{"phase":"commentary"}}}');`,
        `insert into session_message values ('msg_p_2', 'ses_phase', 'assistant', 2, ${now - 200}, ${now - 100}, '{"finish":"stop"}');`,
        `insert into session_part values ('msg_p_2', 'ses_phase', 0, 'text', null, ${now - 150}, ${now - 100}, '{"type":"text","text":"newer unphased answer"}');`,
        // Case 3: native.openai.phase = 'final_answer' alone marks terminal_done without idle/finish
        `insert into session_v2 values ('ses_native_phase', '${workDir}', 'tag-native-phase', ${now - 500}, ${now});`,
        `insert into session_message values ('msg_np_1', 'ses_native_phase', 'assistant', 1, ${now - 200}, ${now - 100}, '{"agent":"build"}');`,
        `insert into session_part values ('msg_np_1', 'ses_native_phase', 0, 'text', null, ${now - 150}, ${now - 100}, '{"type":"text","text":"native phase final","native":{"openai":{"phase":"final_answer"}}}');`,
      ].join("\n");
      const created = spawnSync("sqlite3", [dbPath, sql], { encoding: "utf8" });
      assert.equal(created.status, 0, created.stderr);

      const env = { HOME: dir, XDG_DATA_HOME: xdgData };
      const failedTranscript = resolveOpencodeTranscriptByTitle(workDir, env, "tag-failed");
      const failedActivity = deriveNativeTranscriptActivity("opencode", failedTranscript, { nowMs: now + 100 });
      assert.notEqual(failedActivity.reason, "terminal_done");

      const phaseTranscript = resolveOpencodeTranscriptByTitle(workDir, env, "tag-phase");
      assert.equal(indexNativeAssistantCompletion("opencode", phaseTranscript)?.message, "newer unphased answer");

      const nativePhaseTranscript = resolveOpencodeTranscriptByTitle(workDir, env, "tag-native-phase");
      const nativePhaseActivity = deriveNativeTranscriptActivity("opencode", nativePhaseTranscript, { nowMs: now + 100 });
      assert.equal(nativePhaseActivity.status, "idle");
      assert.equal(nativePhaseActivity.reason, "terminal_done");
      assert.equal(nativePhaseActivity.message, "native phase final");
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
);
