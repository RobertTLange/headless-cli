import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildAgentCommand, buildInteractiveAgentCommand } from "../src/agents.ts";
import { runCli } from "../src/cli.ts";
import { parseHeadlessConfig } from "../src/config.ts";
import { prepareMcpRuntime, readMcpConfig, renderCodexMcpConfigToml } from "../src/mcp.ts";
import { extractFinalMessage } from "../src/output.ts";

const tempDir = mkdtempSync(join(tmpdir(), "headless-mcp-test-"));
test.after(() => rmSync(tempDir, { recursive: true, force: true }));

function writeJson(name: string, value: unknown): string {
  const path = join(tempDir, name);
  writeFileSync(path, JSON.stringify(value));
  return path;
}

const sampleMcp = {
  mcpServers: {
    browser: {
      command: "python3",
      args: ["-m", "agentichealth.browser_tool"],
      allowedTools: ["browser_navigate", "browser_snapshot"],
      deniedTools: ["browser_evaluate"],
      toolTimeoutSec: 1560,
      startupTimeoutSec: 60,
    },
  },
};

const sampleSchema = {
  type: "object",
  additionalProperties: false,
  required: ["summary"],
  properties: { summary: { type: "string" } },
};

async function cli(
  args: string[],
  env?: Record<string, string | undefined>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(args, {
    env,
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
  });
  return { code, stdout: stdout.join(""), stderr: stderr.join("") };
}

test("readMcpConfig validates server definitions strictly", () => {
  const validPath = writeJson("valid-mcp.json", sampleMcp);
  const parsed = readMcpConfig(validPath);
  assert.deepEqual(parsed.mcpServers.browser?.allowedTools, ["browser_navigate", "browser_snapshot"]);
  assert.deepEqual(parsed.mcpServers.browser?.deniedTools, ["browser_evaluate"]);

  assert.throws(() => readMcpConfig(writeJson("empty.json", { mcpServers: {} })), /at least one MCP server/);
  assert.throws(
    () => readMcpConfig(writeJson("bad-name.json", { mcpServers: { "bad name": { command: "echo" } } })),
    /invalid server name/,
  );
  assert.throws(
    () => readMcpConfig(writeJson("bad-tool.json", { mcpServers: { s: { command: "echo", allowedTools: ["bad tool"] } } })),
    /invalid tool name/,
  );
  assert.throws(
    () => readMcpConfig(writeJson("bad-timeout.json", { mcpServers: { s: { command: "echo", toolTimeoutSec: 0 } } })),
    /positive integer/,
  );
});

test("builds strict MCP commands for claude, codex, and antigravity", () => {
  const mcpPath = writeJson("build-mcp.json", sampleMcp);
  const schemaPath = writeJson("schema.json", sampleSchema);

  const claude = buildAgentCommand(
    "claude",
    {
      prompt: "check site",
      allow: "mcp",
      mcpConfigFile: mcpPath,
      outputSchemaFile: schemaPath,
      systemPrompt: "Be strict.",
      maxTurns: 40,
    },
    {},
  );
  assert.equal(claude.stdinText, "check site");
  assert.ok(claude.args.includes("--tools"));
  assert.equal(claude.args[claude.args.indexOf("--tools") + 1], "");
  assert.ok(claude.args.includes("--strict-mcp-config"));
  assert.equal(claude.args[claude.args.indexOf("--mcp-config") + 1], mcpPath);
  assert.equal(
    claude.args[claude.args.indexOf("--allowedTools") + 1],
    "mcp__browser__browser_navigate,mcp__browser__browser_snapshot",
  );
  assert.equal(claude.args[claude.args.indexOf("--disallowedTools") + 1], "mcp__browser__browser_evaluate");
  assert.equal(claude.args[claude.args.indexOf("--system-prompt") + 1], "Be strict.");
  assert.equal(claude.args[claude.args.indexOf("--max-turns") + 1], "40");
  assert.ok(!claude.args.includes("--dangerously-skip-permissions"));
  assert.equal(claude.env?.CLAUDE_CODE_DISABLE_FILE_MENTIONS, "1");
  assert.equal(claude.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");

  const codex = buildAgentCommand(
    "codex",
    {
      prompt: "check site",
      allow: "mcp",
      mcpConfigFile: mcpPath,
      outputSchemaFile: schemaPath,
      systemPrompt: "Be strict.",
    },
    {},
  );
  assert.equal(codex.stdinText, "Be strict.\n\ncheck site");
  assert.ok(codex.args.includes("--no-daemon"));
  assert.ok(codex.args.includes("--no-subagents"));
  assert.ok(codex.args.includes("--ephemeral"));
  assert.ok(codex.args.includes("--ignore-rules"));
  assert.ok(!codex.args.includes("--ignore-user-config"));
  assert.ok(!codex.args.includes("--dangerously-bypass-approvals-and-sandbox"));
  assert.ok(codex.args.includes("shell_tool"));
  assert.ok(codex.args.includes("multi_agent_v2"));
  assert.ok(!codex.args.includes("code_mode_host"));
  assert.equal(codex.args[codex.args.indexOf("--output-schema") + 1], schemaPath);

  const agy = buildAgentCommand(
    "antigravity",
    {
      prompt: "check site",
      model: "gemini-4-neon-high",
      allow: "mcp",
      mcpConfigFile: mcpPath,
      mcpRuntime: { antigravitySettingsFile: "/tmp/settings.json" },
      outputSchemaFile: schemaPath,
      systemPrompt: "Be strict.",
    },
    {},
  );
  assert.ok(agy.args.includes("--no-server"));
  assert.ok(agy.args.includes("--disable-slash-commands"));
  assert.ok(agy.args.includes("--sandbox"));
  assert.equal(agy.args[agy.args.indexOf("--settings") + 1], "/tmp/settings.json");
  assert.equal(agy.args[agy.args.indexOf("--json-schema") + 1], schemaPath);
  assert.equal(agy.args[agy.args.indexOf("-p") + 1], "Be strict.\n\ncheck site");
  assert.ok(!agy.args.includes("--dangerously-skip-permissions"));
});

test("prepareMcpRuntime isolates config and cleans up for all three agents", () => {
  const mcp = readMcpConfig(writeJson("runtime-mcp.json", sampleMcp));

  const claudeRuntime = prepareMcpRuntime("claude", mcp, {});
  try {
    assert.ok(claudeRuntime.patch.claudeMcpConfigFile);
    const written = JSON.parse(readFileSync(claudeRuntime.patch.claudeMcpConfigFile!, "utf8"));
    assert.deepEqual(Object.keys(written.mcpServers), ["browser"]);
    assert.equal(written.mcpServers.browser.allowedTools, undefined);
    assert.equal(claudeRuntime.commandEnv.MCP_TOOL_TIMEOUT, "1560000");
    assert.equal(claudeRuntime.commandEnv.MCP_TIMEOUT, "60000");
  } finally {
    claudeRuntime.cleanup();
  }
  assert.ok(!existsSync(claudeRuntime.patch.claudeMcpConfigFile!));

  const fakeHome = mkdtempSync(join(tempDir, "fake-home-"));
  mkdirSync(join(fakeHome, ".codex"), { recursive: true });
  writeFileSync(join(fakeHome, ".codex", "auth.json"), '{"token":"ok"}');
  writeFileSync(join(fakeHome, ".codex", "AGENTS.md"), "personal rules");
  const codexRuntime = prepareMcpRuntime("codex", mcp, { HOME: fakeHome });
  try {
    const codexHome = codexRuntime.commandEnv.CODEX_HOME!;
    assert.ok(existsSync(join(codexHome, "auth.json")));
    assert.ok(!existsSync(join(codexHome, "AGENTS.md")));
    const toml = readFileSync(join(codexHome, "config.toml"), "utf8");
    assert.match(toml, /approval_policy = "never"/);
    assert.match(toml, /default_tools_approval_mode = "approve"/);
    assert.match(toml, /enabled_tools = \["browser_navigate", "browser_snapshot"\]/);
    assert.match(toml, /disabled_tools = \["browser_evaluate"\]/);
  } finally {
    codexRuntime.cleanup();
  }
  assert.ok(!existsSync(codexRuntime.commandEnv.CODEX_HOME!));

  mkdirSync(join(fakeHome, ".gemini", "antigravity-cli"), { recursive: true });
  mkdirSync(join(fakeHome, ".gemini", "config"), { recursive: true });
  writeFileSync(join(fakeHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "tok");
  writeFileSync(join(fakeHome, ".gemini", "config", "AGENTS.md"), "user global rules");
  const agyRuntime = prepareMcpRuntime("antigravity", mcp, { HOME: fakeHome });
  try {
    const overlayHome = agyRuntime.commandEnv.HOME!;
    assert.ok(existsSync(join(overlayHome, ".gemini", "antigravity-cli", "antigravity-oauth-token")));
    assert.ok(!existsSync(join(overlayHome, ".gemini", "config", "AGENTS.md")));
    const mcpCfg = JSON.parse(readFileSync(join(overlayHome, ".gemini", "config", "mcp_config.json"), "utf8"));
    assert.deepEqual(Object.keys(mcpCfg.mcpServers), ["browser"]);
    const hooksCfg = JSON.parse(readFileSync(join(overlayHome, ".gemini", "config", "hooks.json"), "utf8"));
    assert.ok(hooksCfg["headless-mcp-only"]);
    const settings = JSON.parse(readFileSync(agyRuntime.patch.antigravitySettingsFile!, "utf8"));
    assert.ok(settings.permissions.allow.includes("execute_url(*)"));
    assert.ok(settings.permissions.allow.includes("read_url(*)"));
    assert.ok(
      settings.permissions.allow.some((rule: string) => rule.endsWith("/brain/**/.system_generated/steps/**)")),
    );
    assert.ok(settings.permissions.allow.includes("mcp(browser/browser_navigate)"));
    assert.ok(settings.permissions.deny.includes("mcp(browser/browser_evaluate)"));
    assert.ok(settings.permissions.deny.includes("run_command(*)"));
  } finally {
    agyRuntime.cleanup();
  }
  assert.ok(!existsSync(agyRuntime.commandEnv.HOME!));
});

test("renderCodexMcpConfigToml emits env tables and timeouts", () => {
  const toml = renderCodexMcpConfigToml({
    mcpServers: {
      http: { command: "python3", args: ["-m", "tool"], env: { FOO: "bar" }, toolTimeoutSec: 900 },
    },
  });
  assert.match(toml, /\[mcp_servers\.http\]/);
  assert.match(toml, /tool_timeout_sec = 900/);
  assert.match(toml, /\[mcp_servers\.http\.env\]\nFOO = "bar"/);
});

test("allow mcp fails closed on unsupported agents, missing config, and incompatible modes", async () => {
  const mcpPath = writeJson("fail-mcp.json", sampleMcp);
  assert.throws(
    () => buildAgentCommand("gemini", { prompt: "hi", allow: "mcp", mcpConfigFile: mcpPath }, {}),
    /--allow mcp is supported only by claude, codex, and antigravity/,
  );
  assert.throws(
    () => buildAgentCommand("claude", { prompt: "hi", allow: "mcp" }, {}),
    /--allow mcp requires --mcp-config/,
  );
  assert.throws(
    () => buildAgentCommand("claude", { prompt: "hi", allow: "none", mcpConfigFile: mcpPath }, {}),
    /--mcp-config requires --allow mcp/,
  );
  assert.throws(
    () => buildInteractiveAgentCommand("claude", { prompt: "hi", allow: "mcp", mcpConfigFile: mcpPath }, {}),
    /--allow mcp cannot be used with --tmux/,
  );
  assert.throws(() => parseHeadlessConfig('[roles.worker]\nallow = "mcp"\n'), /cannot be mcp/);

  for (const [args, pattern] of [
    [["antigravity", "--allow", "mcp", "--prompt", "hi"], /--allow mcp requires --mcp-config/],
    [["antigravity", "--mcp-config", mcpPath, "--prompt", "hi"], /--mcp-config requires --allow mcp/],
    [["antigravity", "--allow", "mcp", "--mcp-config", mcpPath, "--docker", "--prompt", "hi"], /cannot be used with --docker or --modal/],
    [["codex", "--allow", "mcp", "--mcp-config", mcpPath, "--profile", "p", "--prompt", "hi"], /cannot be used with --profile/],
    [["cron", "add", "antigravity", "--every", "1h", "--allow", "mcp", "--mcp-config", mcpPath, "--prompt", "hi"], /--allow mcp and --mcp-config can only be used with one-shot/],
  ] as const) {
    const res = await cli([...args]);
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, pattern);
  }
});

test("extractFinalMessage reads antigravity structured_output from result event", () => {
  const trace = JSON.stringify({
    event: "result",
    result: {
      status: "SUCCESS",
      response: "extra prose",
      structured_output: { summary: "ok" },
    },
  });
  assert.equal(extractFinalMessage("antigravity", trace), '{"summary":"ok"}');
});

test("antigravity --allow mcp --output-schema runs end-to-end with stub agy binary", async () => {
  const mcpPath = writeJson("e2e-mcp.json", sampleMcp);
  const schemaPath = writeJson("e2e-schema.json", sampleSchema);
  const sysPath = join(tempDir, "sys.txt");
  writeFileSync(sysPath, "System instructions.");

  const stubBin = join(tempDir, "fake-agy");
  writeFileSync(
    stubBin,
    `#!/bin/sh
echo '{"event":"init","init":{"model":"gemini-4-neon-high","tools":["call_mcp_tool","finish"]}}'
echo '{"event":"result","result":{"status":"SUCCESS","structured_output":{"summary":"all good"},"usage":{"input_tokens":100,"output_tokens":20,"total_tokens":120}}}'
`,
  );
  chmodSync(stubBin, 0o755);

  const fakeHome = mkdtempSync(join(tempDir, "e2e-home-"));
  mkdirSync(join(fakeHome, ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(join(fakeHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "tok");

  const res = await cli(
    [
      "antigravity",
      "--model",
      "gemini-4-neon-high",
      "--allow",
      "mcp",
      "--mcp-config",
      mcpPath,
      "--system-prompt-file",
      sysPath,
      "--output-schema",
      schemaPath,
      "--prompt",
      "run check",
      "--json",
      "--usage",
    ],
    { ...process.env, HOME: fakeHome, AGY_CLI_BIN: stubBin },
  );
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /"structured_output":\{"summary":"all good"\}/);
  assert.match(res.stdout, /"usage":\{/);
});
