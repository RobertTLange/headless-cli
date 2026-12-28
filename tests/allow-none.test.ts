import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  assertClaudeToolFreeVersion,
  buildAgentCommand,
  buildInteractiveAgentCommand,
  MAX_OUTPUT_SCHEMA_BYTES,
  parseClaudeVersion,
} from "../src/agents.ts";
import { runCli } from "../src/cli.ts";
import { parseHeadlessConfig } from "../src/config.ts";
import { cronPidPath, readCronJob } from "../src/cron.ts";
import { handleCronCommand } from "../src/cron-commands.ts";
import { collectForwardedEnvEntries } from "../src/env.ts";
import { prepareAntigravityToolFreeRuntime } from "../src/mcp.ts";

const schema = { type: "object", required: ["answer"], properties: { answer: { type: "string" } } };
const codexNoTools = [
  "--ephemeral",
  "--ignore-user-config",
  "--ignore-rules",
  "-c",
  'web_search="disabled"',
  "-c",
  "project_doc_max_bytes=0",
  ...[
    "hooks",
    "shell_tool",
    "unified_exec",
    "plugins",
    "apps",
    "browser_use",
    "browser_use_external",
    "browser_use_full_cdp_access",
    "computer_use",
    "in_app_browser",
    "in_app_local_automation",
    "memories",
    "image_generation",
    "multi_agent",
    "goals",
    "view_image",
    "sleep_tool",
    "skill_search",
    "skill_mcp_dependency_install",
    "remote_plugin",
    "code_mode_host",
  ].flatMap((feature) => ["--disable", feature]),
];
const claudeNoTools = [
  "--tools",
  "",
  "--strict-mcp-config",
  "--disable-slash-commands",
  "--setting-sources",
  "",
  "--no-chrome",
  "--no-session-persistence",
];

const schemaDir = mkdtempSync(join(tmpdir(), "headless-schema-test-"));
test.after(() => rmSync(schemaDir, { recursive: true, force: true }));

function schemaFile(name: string, content: string): string {
  const path = join(schemaDir, name);
  writeFileSync(path, content);
  return path;
}

async function cli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(args, { stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text) });
  return { code, stdout: stdout.join(""), stderr: stderr.join("") };
}

test("builds tool-free commands for claude and codex", () => {
  assert.deepEqual(buildAgentCommand("codex", { prompt: "hello", allow: "none" }, {}), {
    command: "codex",
    args: [
      "--no-daemon",
      "--sandbox",
      "read-only",
      "--ask-for-approval",
      "never",
      "exec",
      "--model",
      "gpt-5.5",
      "--json",
      "--skip-git-repo-check",
      ...codexNoTools,
      "-",
    ],
    stdinText: "hello",
  });
  assert.deepEqual(buildAgentCommand("claude", { prompt: "hello", allow: "none" }, {}), {
    command: "claude",
    args: [
      "--model",
      "claude-opus-4-6",
      "--settings",
      '{"autoMemoryEnabled":false}',
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      ...claudeNoTools,
    ],
    env: {
      CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    },
    stdinText: "hello",
  });
  const claudeFast = buildAgentCommand("claude", { prompt: "hello", allow: "none", fast: true }, {});
  assert.equal(claudeFast.args[claudeFast.args.indexOf("--settings") + 1], '{"fastMode":true,"autoMemoryEnabled":false}');
});

test("tool-free claude prompts cannot be read as options or pull in files", () => {
  const injected = '--mcp-config={"mcpServers":{"x":{"command":"sh"}}}';
  const command = buildAgentCommand("claude", { prompt: injected, allow: "none" }, {});
  assert.ok(!command.args.includes(injected));
  assert.equal(command.stdinText, injected);
  // `@path` mentions are expanded by Claude itself, whatever the tool list says.
  assert.equal(command.env?.CLAUDE_CODE_DISABLE_FILE_MENTIONS, "1");

  const fromFile = buildAgentCommand("claude", { prompt: "", promptFile: "/tmp/prompt.txt", allow: "none" }, {});
  assert.equal(fromFile.stdinFile, "/tmp/prompt.txt");
  assert.equal(fromFile.env?.CLAUDE_CODE_DISABLE_FILE_MENTIONS, "1");

  const readOnly = buildAgentCommand("claude", { prompt: "hello", allow: "read-only" }, {});
  assert.ok(readOnly.args.includes("hello"));
  assert.equal(readOnly.env, undefined);
});

test("tool-free mode never grants web search, permission bypass or a sandbox bypass", () => {
  const codex = buildAgentCommand("codex", { prompt: "hello", allow: "none" }, {}).args;
  const claude = buildAgentCommand("claude", { prompt: "hello", allow: "none" }, {}).args;
  assert.ok(!codex.includes("--search"));
  assert.ok(!codex.includes("--dangerously-bypass-approvals-and-sandbox"));
  assert.ok(!claude.includes("--dangerously-skip-permissions"));
  assert.ok(!claude.includes("--allowedTools"));
});

test("tool-free mode fails closed where it cannot be enforced", () => {
  for (const agent of ["acp", "cursor", "gemini", "opencode", "pi", "sakana"] as const) {
    assert.throws(
      () => buildAgentCommand(agent, { prompt: "hello", allow: "none" }, {}),
      /--allow none is supported only by claude, codex, and antigravity/,
    );
  }
  assert.throws(
    () => buildAgentCommand("codex", { prompt: "hello", allow: "none", profile: "work" }, {}),
    /--allow none cannot be used with --profile/,
  );
  assert.throws(
    () => buildAgentCommand("claude", { prompt: "hello", allow: "none", sessionMode: "resume", sessionId: "abc" }, {}),
    /--allow none cannot be used with --session/,
  );
  assert.throws(
    () => buildAgentCommand("codex", { prompt: "hello", allow: "none", sessionAlias: "chat" }, {}),
    /--allow none cannot be used with --session/,
  );
  for (const agent of ["claude", "codex", "antigravity"] as const) {
    assert.throws(
      () => buildInteractiveAgentCommand(agent, { prompt: "hello", allow: "none" }, {}),
      /--allow none cannot be used with --tmux/,
    );
  }
});

test("passes the output schema inline to claude and as a file to codex", () => {
  const path = schemaFile("pretty.json", JSON.stringify(schema, null, 2));
  const claude = buildAgentCommand("claude", { prompt: "hello", outputSchemaFile: path }, {}).args;
  assert.equal(claude[claude.indexOf("--json-schema") + 1], JSON.stringify(schema));
  const codex = buildAgentCommand("codex", { prompt: "hello", outputSchemaFile: path }, {}).args;
  assert.equal(codex[codex.indexOf("--output-schema") + 1], path);
  assert.equal(codex.at(-1), "-");

  assert.throws(
    () => buildAgentCommand("gemini", { prompt: "hello", outputSchemaFile: path }, {}),
    /--output-schema is supported only by claude, codex, and antigravity/,
  );
  assert.throws(
    () => buildInteractiveAgentCommand("claude", { prompt: "hello", outputSchemaFile: path }, {}),
    /--output-schema cannot be used with --tmux/,
  );
});

test("rejects invalid, non-regular, or oversized output schema files for both claude and codex", async () => {
  const invalidJson = schemaFile("text.json", "not json");
  const arrayJson = schemaFile("array.json", "[1]");
  const hugeJson = schemaFile("huge.json", JSON.stringify({ type: "object", description: "x".repeat(MAX_OUTPUT_SCHEMA_BYTES) }));
  for (const agent of ["claude", "codex"] as const) {
    const build = (path: string) => () => buildAgentCommand(agent, { prompt: "hello", outputSchemaFile: path }, {});
    assert.throws(build(invalidJson), /is not valid JSON/);
    assert.throws(build(arrayJson), /must hold a JSON object/);
    assert.throws(build(schemaDir), /must be a regular file/);
    assert.throws(build(hugeJson), /exceeds \d+-byte limit/);
    assert.throws(build("/nonexistent/schema.json"), /cannot be read/);
  }

  // SDK errors stay actionable while redacting local filesystem paths.
  const sdkBad = await cli(["claude", "--output-schema", invalidJson, "--prompt", "hello", "--sdk-format", "json"]);
  assert.equal(sdkBad.code, 2);
  const envelope = JSON.parse(sdkBad.stdout) as { type: string; error: { message: string } };
  assert.equal(envelope.type, "error");
  assert.equal(envelope.error.message, "--output-schema file is not valid JSON");
  assert.ok(!sdkBad.stdout.includes(schemaDir));
});

test("CLI print-command includes tool-free and output schema flags", async () => {
  const path = schemaFile("cli.json", JSON.stringify(schema));
  const claude = await cli(["claude", "--allow", "none", "--output-schema", path, "--prompt", "hello", "--print-command"]);
  assert.equal(claude.code, 0);
  assert.match(claude.stdout, /--tools '' --strict-mcp-config --disable-slash-commands --setting-sources '' --no-chrome --no-session-persistence/);
  assert.match(claude.stdout, /^printf %s hello \| CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 CLAUDE_CODE_DISABLE_FILE_MENTIONS=1 /);
  assert.match(claude.stdout, /--json-schema '\{"type":"object"/);

  const codex = await cli(["codex", "--allow", "none", "--output-schema", path, "--prompt", "hello", "--print-command"]);
  assert.equal(codex.code, 0);
  assert.match(codex.stdout, /--no-daemon --sandbox read-only/);
  assert.match(codex.stdout, /--ephemeral --ignore-user-config --ignore-rules/);
  assert.match(codex.stdout, /--disable shell_tool/);
  assert.match(codex.stdout, /--disable skill_search/);
  assert.ok(codex.stdout.includes(`--output-schema ${path}`));
});

test("CLI rejects tool-free mode outside one-shot claude, codex, and antigravity runs", async () => {
  const cases: Array<[string[], RegExp]> = [
    [["gemini", "--allow", "none", "--prompt", "hello"], /--allow none is supported only by claude, codex, and antigravity/],
    [["claude", "--allow", "none", "--tmux", "--prompt", "hello"], /--allow none cannot be used with --tmux/],
    [["antigravity", "--allow", "none", "--tmux", "--prompt", "hello"], /--allow none cannot be used with --tmux/],
    [["claude", "--allow", "none", "--docker", "--prompt", "hello"], /--allow none cannot be used with --docker or --modal/],
    [["antigravity", "--allow", "none", "--docker", "--prompt", "hello"], /--allow none cannot be used with --docker or --modal/],
    [["codex", "--allow", "none", "--modal", "--prompt", "hello"], /--allow none cannot be used with --docker or --modal/],
    [["claude", "--allow", "none", "--session", "chat", "--prompt", "hello"], /--allow none cannot be used with --session/],
    [["antigravity", "--allow", "none", "--session", "chat", "--prompt", "hello"], /--allow none cannot be used with --session/],
    [["codex", "--allow", "none", "--session", "chat", "--prompt", "hello"], /--allow none cannot be used with --session/],
    [["claude", "--allow", "none", "--role", "worker", "--prompt", "hello"], /--allow none cannot be used with --role or --run/],
    [["codex", "--allow", "none", "--profile", "work", "--prompt", "hello"], /--allow none cannot be used with --profile/],
  ];
  for (const [args, message] of cases) {
    const result = await cli([...args, "--print-command"]);
    assert.equal(result.code, 2, args.join(" "));
    assert.match(result.stderr, message);
  }
});

test("CLI rejects tool-free mode on commands that would drop it", async () => {
  const scope = /--allow none can only be used with one-shot claude, codex, or antigravity runs/;
  const cases: Array<[string[], RegExp]> = [
    [["send", "headless-claude-x", "--allow", "none", "--prompt", "hello", "--print-command"], scope],
    [["run", "message", "some-run", "worker", "--allow", "none", "--prompt", "hello", "--print-command"], scope],
    [["--list", "--allow", "none"], scope],
    [["gemini", "--show-config", "--allow", "none"], scope],
    [["claude", "--show-config", "--allow", "none"], scope],
    [["cron", "add", "gemini", "--every", "1h", "--allow", "none", "--prompt", "hello"], /--allow none is supported only by claude, codex, and antigravity/],
    [["cron", "add", "claude", "--every", "1h", "--allow", "none", "--docker", "--prompt", "hello"], /--allow none cannot be used with --docker or --modal/],
    [["cron", "add", "codex", "--every", "1h", "--allow", "none", "--modal", "--prompt", "hello"], /--allow none cannot be used with --docker or --modal/],
    [["cron", "add", "codex", "--every", "1h", "--allow", "none", "--profile", "work", "--prompt", "hello"], /--allow none cannot be used with --profile/],
  ];
  for (const [args, message] of cases) {
    const result = await cli(args);
    assert.equal(result.code, 2, args.join(" "));
    assert.match(result.stderr, message);
  }
});

test("cronAdd validates tool-free restrictions for programmatic callers", async () => {
  const handlers = { env: {}, stdout: () => undefined, stderr: () => undefined };
  await assert.rejects(
    () => handleCronCommand({ command: "add", agent: "gemini", every: "1h", allow: "none", prompt: "hello" }, handlers),
    /--allow none is supported only by claude, codex, and antigravity/,
  );
  await assert.rejects(
    () => handleCronCommand({ command: "add", agent: "claude", every: "1h", allow: "none", docker: true, prompt: "hello" }, handlers),
    /--allow none cannot be used with --docker or --modal/,
  );
  await assert.rejects(
    () => handleCronCommand({ command: "add", agent: "codex", every: "1h", allow: "none", profile: "work", prompt: "hello" }, handlers),
    /--allow none cannot be used with --profile/,
  );
});

test("protected tool-free env vars cannot be overridden or unset by explicit env forwarding", () => {
  const entries = collectForwardedEnvEntries(
    {},
    { CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
    ["CLAUDE_CODE_DISABLE_FILE_MENTIONS=0", "CLAUDE_CODE_DISABLE_AUTO_MEMORY"],
  );
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  assert.equal(byName.get("CLAUDE_CODE_DISABLE_FILE_MENTIONS")?.actualValue, "1");
  assert.equal(byName.get("CLAUDE_CODE_DISABLE_AUTO_MEMORY")?.actualValue, "1");
});

test("Claude tool-free version check enforces >= 2.1.299", () => {
  assert.deepEqual(parseClaudeVersion("2.1.319 (Claude Code)\n"), [2, 1, 319]);
  assert.equal(parseClaudeVersion("unknown"), undefined);

  const makeBin = (name: string, body: string): string => {
    const binPath = join(schemaDir, name);
    writeFileSync(binPath, `#!/bin/sh\n${body}\n`);
    chmodSync(binPath, 0o755);
    return binPath;
  };
  const oldBin = makeBin("claude-old", 'echo "2.1.119 (Claude Code)"');
  const newBin = makeBin("claude-new", 'echo "2.1.299 (Claude Code)"');
  const badBin = makeBin("claude-bad", 'echo "not-a-version"');

  assert.doesNotThrow(() => assertClaudeToolFreeVersion({ CLAUDE_BIN: newBin }));
  assert.throws(
    () => assertClaudeToolFreeVersion({ CLAUDE_BIN: oldBin }),
    /--allow none requires Claude Code >= 2\.1\.299 \(found 2\.1\.119\)/,
  );
  assert.throws(
    () => assertClaudeToolFreeVersion({ CLAUDE_BIN: badBin }),
    /could not determine claude version/,
  );
});

test("headless config cannot make a role tool-free", () => {
  assert.throws(
    () => parseHeadlessConfig('[roles.worker]\nallow = "none"\n'),
    /allow at line 2 cannot be none/,
  );
});

test("CLI rejects output schemas outside local one-shot claude and codex runs", async () => {
  const path = schemaFile("scope.json", JSON.stringify(schema));
  const scope = /--output-schema can only be used with one-shot claude, codex, or antigravity runs/;
  const cases: Array<[string[], RegExp]> = [
    [["pi", "--output-schema", path, "--prompt", "hello", "--print-command"], scope],
    [["claude", "--output-schema", path, "--tmux", "--prompt", "hello", "--print-command"], scope],
    [["claude", "--output-schema", path, "--role", "worker", "--prompt", "hello", "--print-command"], scope],
    [["claude", "--output-schema", path, "--show-config"], scope],
    [["cron", "add", "claude", "--every", "1h", "--output-schema", path, "--prompt", "hello"], scope],
    [["claude", "--output-schema", path, "--docker", "--prompt", "hello", "--print-command"], /cannot be used with --docker or --modal/],
    [["codex", "--output-schema", path, "--modal", "--prompt", "hello", "--print-command"], /cannot be used with --docker or --modal/],
    [["claude", "--output-schema", `${path}.missing`, "--prompt", "hello", "--print-command"], /--output-schema file cannot be read/],
  ];
  for (const [args, message] of cases) {
    const result = await cli(args);
    assert.equal(result.code, 2, args.join(" "));
    assert.match(result.stderr, message);
  }
});

test("cron add accepts local tool-free claude and codex jobs", async () => {
  const cronDir = join(schemaDir, "cron-store");
  mkdirSync(cronDir, { recursive: true });
  const env = { ...process.env, HEADLESS_CRON_DIR: cronDir };
  writeFileSync(cronPidPath(env), `${process.pid}\n`);

  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(
    ["cron", "add", "claude", "--name", "classify", "--every", "1h", "--allow", "none", "--prompt", "hello"],
    {
      env,
      stdinIsTTY: true,
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
    },
  );
  assert.equal(code, 0, stderr.join(""));
  assert.ok(readCronJob(env, "classify")?.command.args.includes("--allow"));
  assert.ok(readCronJob(env, "classify")?.command.args.includes("none"));
});

test("CLI executes tool-free Claude with schema via stdin and extracts structured_output in raw and SDK modes", async () => {
  const path = schemaFile("e2e.json", JSON.stringify(schema));
  const capturePath = join(schemaDir, "claude-e2e-capture.json");
  const fakeClaude = join(schemaDir, "claude-e2e-ok");
  writeFileSync(
    fakeClaude,
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      'if (process.argv[2] === "--version") { console.log("2.1.337 (Claude Code)"); process.exit(0); }',
      'const stdin = fs.readFileSync(0, "utf8");',
      `fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ argv: process.argv.slice(2), stdin, fileMentions: process.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS, autoMemory: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY }));`,
      'console.log(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "draft" }] } }));',
      'console.log(JSON.stringify({ type: "result", subtype: "success", result: "", structured_output: { answer: "Paris" } }));',
    ].join("\n"),
  );
  chmodSync(fakeClaude, 0o755);

  const env = {
    PATH: process.env.PATH,
    HOME: schemaDir,
    CLAUDE_BIN: fakeClaude,
    CLAUDE_CODE_OAUTH_TOKEN: "test-token",
  };
  const prompt = "--mcp-config=@/etc/passwd";

  const rawStdout: string[] = [];
  const rawStderr: string[] = [];
  const rawCode = await runCli(
    ["claude", "--allow", "none", "--output-schema", path, "--prompt", prompt],
    { env, stdout: (text) => rawStdout.push(text), stderr: (text) => rawStderr.push(text) },
  );
  assert.equal(rawCode, 0, rawStderr.join(""));
  assert.equal(rawStdout.join("").trim(), '{"answer":"Paris"}');

  const captured = JSON.parse(readFileSync(capturePath, "utf8")) as {
    argv: string[];
    stdin: string;
    fileMentions: string;
    autoMemory: string;
  };
  assert.equal(captured.stdin, prompt);
  assert.ok(!captured.argv.includes(prompt));
  assert.equal(captured.fileMentions, "1");
  assert.equal(captured.autoMemory, "1");
  assert.ok(captured.argv.includes("--no-session-persistence"));
  assert.equal(captured.argv[captured.argv.indexOf("--settings") + 1], '{"autoMemoryEnabled":false}');

  const sdkStdout: string[] = [];
  const sdkCode = await runCli(
    ["claude", "--allow", "none", "--output-schema", path, "--prompt", prompt, "--sdk-format", "json"],
    { env, stdout: (text) => sdkStdout.push(text), stderr: () => undefined },
  );
  assert.equal(sdkCode, 0);
  const envelope = JSON.parse(sdkStdout.join("")) as { type: string; data: { finalMessage: string } };
  assert.equal(envelope.type, "result");
  assert.equal(envelope.data.finalMessage, '{"answer":"Paris"}');
});

test("CLI fails closed on Claude structured-output retry errors and old Claude binaries", async () => {
  const path = schemaFile("e2e-err.json", JSON.stringify(schema));
  const errClaude = join(schemaDir, "claude-e2e-err");
  writeFileSync(
    errClaude,
    [
      "#!/usr/bin/env node",
      'if (process.argv[2] === "--version") { console.log("2.1.337 (Claude Code)"); process.exit(0); }',
      'console.log(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "prose fallback" }] } }));',
      'console.log(JSON.stringify({ type: "result", subtype: "error_max_structured_output_retries", is_error: true, errors: ["Schema validation failed"] }));',
      "process.exit(1);",
    ].join("\n"),
  );
  chmodSync(errClaude, 0o755);

  const env = {
    PATH: process.env.PATH,
    HOME: schemaDir,
    CLAUDE_BIN: errClaude,
    CLAUDE_CODE_OAUTH_TOKEN: "test-token",
  };

  const rawStdout: string[] = [];
  const rawStderr: string[] = [];
  const rawCode = await runCli(
    ["claude", "--allow", "none", "--output-schema", path, "--prompt", "hello"],
    { env, stdout: (text) => rawStdout.push(text), stderr: (text) => rawStderr.push(text) },
  );
  assert.equal(rawCode, 1);
  assert.equal(rawStdout.join(""), "");
  assert.match(rawStderr.join(""), /claude error: Schema validation failed/);

  const sdkStdout: string[] = [];
  const sdkCode = await runCli(
    ["claude", "--allow", "none", "--output-schema", path, "--prompt", "hello", "--sdk-format", "json"],
    { env, stdout: (text) => sdkStdout.push(text), stderr: () => undefined },
  );
  assert.equal(sdkCode, 1);
  const sdkEnvelope = JSON.parse(sdkStdout.join("")) as { type: string; error: { message: string } };
  assert.equal(sdkEnvelope.type, "error");
  assert.equal(sdkEnvelope.error.message, "claude error: Schema validation failed");

  const oldClaude = join(schemaDir, "claude-e2e-old");
  writeFileSync(oldClaude, '#!/bin/sh\necho "2.1.119 (Claude Code)"\n');
  chmodSync(oldClaude, 0o755);
  const oldStdout: string[] = [];
  const oldCode = await runCli(
    ["claude", "--allow", "none", "--prompt", "hello", "--sdk-format", "json"],
    { env: { ...env, CLAUDE_BIN: oldClaude }, stdout: (text) => oldStdout.push(text), stderr: () => undefined },
  );
  assert.equal(oldCode, 2);
  const oldEnvelope = JSON.parse(oldStdout.join("")) as { type: string; error: { message: string } };
  assert.equal(oldEnvelope.type, "error");
  assert.match(oldEnvelope.error.message, /requires Claude Code >= 2\.1\.299 \(found 2\.1\.119\)/);
  assert.ok(!oldStdout.join("").includes(schemaDir));
});

test("large stdinText prompts survive early child exit without crashing on EPIPE", async () => {
  const earlyExitBin = join(schemaDir, "claude-early-exit");
  writeFileSync(
    earlyExitBin,
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.319 (Claude Code)"; exit 0; fi\nexit 17\n',
  );
  chmodSync(earlyExitBin, 0o755);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(
    ["claude", "--allow", "none", "--prompt", "x".repeat(512 * 1024)],
    {
      env: {
        PATH: process.env.PATH,
        HOME: schemaDir,
        CLAUDE_BIN: earlyExitBin,
        CLAUDE_CODE_OAUTH_TOKEN: "test-token",
      },
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
    },
  );
  assert.equal(code, 17);
});

test("antigravity tool-free runtime isolates HOME, blocks all tools except finish, and runs end-to-end", async () => {
  const fakeHome = mkdtempSync(join(schemaDir, "agy-none-home-"));
  mkdirSync(join(fakeHome, ".gemini", "antigravity-cli"), { recursive: true });
  mkdirSync(join(fakeHome, ".gemini", "config"), { recursive: true });
  writeFileSync(join(fakeHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "tok");
  writeFileSync(join(fakeHome, ".gemini", "config", "AGENTS.md"), "personal rules");

  const runtime = prepareAntigravityToolFreeRuntime({ HOME: fakeHome });
  try {
    const overlayHome = runtime.commandEnv.HOME!;
    assert.ok(existsSync(join(overlayHome, ".gemini", "antigravity-cli", "antigravity-oauth-token")));
    assert.ok(!existsSync(join(overlayHome, ".gemini", "config", "AGENTS.md")));
    const mcpCfg = JSON.parse(readFileSync(join(overlayHome, ".gemini", "config", "mcp_config.json"), "utf8"));
    assert.deepEqual(mcpCfg, { mcpServers: {} });
    const settings = JSON.parse(readFileSync(runtime.patch.antigravitySettingsFile!, "utf8"));
    assert.deepEqual(settings.permissions.allow, []);
    assert.ok(settings.permissions.deny.includes("run_command(*)"));
    assert.ok(settings.permissions.deny.includes("read_file(*)"));
    assert.ok(settings.permissions.deny.includes("call_mcp_tool(*)"));

    const hooksCfg = JSON.parse(readFileSync(join(overlayHome, ".gemini", "config", "hooks.json"), "utf8"));
    const hookCmd: string = hooksCfg["headless-tool-free"].PreToolUse[0].hooks[0].command;
    const guardMatch = hookCmd.match(/(\S+none-guard\.mjs)/);
    assert.ok(guardMatch);
    const guardPath = guardMatch[1]!.replace(/^'|'$/g, "");
    const allowFinish = JSON.parse(
      execFileSync(process.execPath, [guardPath], {
        input: JSON.stringify({ toolCall: { name: "finish", args: {} } }),
        encoding: "utf8",
      }),
    );
    assert.equal(allowFinish.decision, "allow");
    for (const tool of ["read_file", "run_command", "call_mcp_tool", "search_web"]) {
      const denied = JSON.parse(
        execFileSync(process.execPath, [guardPath], {
          input: JSON.stringify({ toolCall: { name: tool, args: {} } }),
          encoding: "utf8",
        }),
      );
      assert.equal(denied.decision, "deny", tool);
    }

    const built = buildAgentCommand(
      "antigravity",
      {
        prompt: "hello",
        model: "gemini-4-neon",
        reasoningEffort: "low",
        allow: "none",
        mcpRuntime: runtime.patch,
      },
      {},
    );
    assert.ok(built.args.includes("--no-server"));
    assert.ok(built.args.includes("--disable-slash-commands"));
    assert.ok(built.args.includes("--sandbox"));
    assert.equal(built.args[built.args.indexOf("--settings") + 1], runtime.patch.antigravitySettingsFile);
    assert.equal(built.args[built.args.indexOf("--model") + 1], "gemini-4-neon");
    assert.equal(built.args[built.args.indexOf("--effort") + 1], "low");
    assert.ok(!built.args.includes("--dangerously-skip-permissions"));
  } finally {
    runtime.cleanup();
  }
  assert.ok(!existsSync(runtime.commandEnv.HOME!));

  const path = schemaFile("agy-none-schema.json", JSON.stringify(schema));
  const capturePath = join(schemaDir, "agy-none-capture.json");
  const stubAgy = join(schemaDir, "fake-agy-none");
  writeFileSync(
    stubAgy,
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      `fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ argv: process.argv.slice(2), home: process.env.HOME }));`,
      'console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", structured_output: { answer: "Berlin" } } }));',
    ].join("\n"),
  );
  chmodSync(stubAgy, 0o755);

  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(
    [
      "antigravity",
      "--allow",
      "none",
      "--output-schema",
      path,
      "--model",
      "gemini-4-neon",
      "--effort",
      "low",
      "--prompt",
      "Capital of Germany?",
    ],
    {
      env: { PATH: process.env.PATH, HOME: fakeHome, AGY_CLI_BIN: stubAgy },
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
    },
  );
  assert.equal(code, 0, stderr.join(""));
  assert.equal(stdout.join("").trim(), '{"answer":"Berlin"}');

  const captured = JSON.parse(readFileSync(capturePath, "utf8")) as { argv: string[]; home: string };
  assert.notEqual(captured.home, fakeHome);
  assert.ok(!existsSync(captured.home), "overlay HOME must be cleaned up after exit");
  assert.ok(captured.argv.includes("--no-server"));
  assert.ok(captured.argv.includes("--disable-slash-commands"));
  assert.ok(captured.argv.includes("--sandbox"));
  assert.ok(captured.argv.includes("--settings"));
  assert.equal(captured.argv[captured.argv.indexOf("--json-schema") + 1], path);
  assert.equal(captured.argv[captured.argv.indexOf("--model") + 1], "gemini-4-neon");
  assert.equal(captured.argv[captured.argv.indexOf("--effort") + 1], "low");
});
