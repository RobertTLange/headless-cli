import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildAgentCommand, buildInteractiveAgentCommand } from "../src/agents.ts";
import { runCli } from "../src/cli.ts";
import { parseHeadlessConfig } from "../src/config.ts";

const schema = { type: "object", required: ["answer"], properties: { answer: { type: "string" } } };
const codexNoTools = [
  "--ignore-user-config",
  "--ignore-rules",
  "-c",
  'web_search="disabled"',
  "-c",
  "project_doc_max_bytes=0",
  ...["hooks", "shell_tool", "unified_exec", "plugins", "apps", "browser_use", "computer_use", "in_app_browser",
    "memories", "image_generation", "multi_agent", "goals", "view_image", "sleep_tool"].flatMap((feature) => ["--disable", feature]),
];
const claudeNoTools = ["--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--setting-sources", "", "--no-chrome"];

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
      "--sandbox",
      "read-only",
      "--ask-for-approval",
      "never",
      "exec",
      "--model",
      "gpt-5.5",
      "-c",
      'service_tier="default"',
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
      '{"fastMode":false}',
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      ...claudeNoTools,
    ],
    env: { CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1" },
    stdinText: "hello",
  });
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
  for (const agent of ["acp", "antigravity", "cursor", "gemini", "opencode", "pi"] as const) {
    assert.throws(
      () => buildAgentCommand(agent, { prompt: "hello", allow: "none" }, {}),
      /--allow none is supported only by claude and codex/,
    );
  }
  assert.throws(
    () => buildAgentCommand("codex", { prompt: "hello", allow: "none", profile: "work" }, {}),
    /--allow none cannot be used with --profile/,
  );
  for (const agent of ["claude", "codex"] as const) {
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
    /--output-schema is supported only by claude and codex/,
  );
  assert.throws(
    () => buildInteractiveAgentCommand("claude", { prompt: "hello", outputSchemaFile: path }, {}),
    /--output-schema cannot be used with --tmux/,
  );
});

test("rejects output schema files that are not a JSON object", () => {
  const build = (path: string) => () => buildAgentCommand("claude", { prompt: "hello", outputSchemaFile: path }, {});
  assert.throws(build(schemaFile("text.json", "not json")), /is not valid JSON/);
  assert.throws(build(schemaFile("array.json", "[1]")), /must hold a JSON object/);
  assert.throws(
    () => buildAgentCommand("claude", { prompt: "hello", outputSchemaFile: "/nonexistent/schema.json" }, {}),
    /cannot be read/,
  );
});

test("CLI print-command includes tool-free and output schema flags", async () => {
  const path = schemaFile("cli.json", JSON.stringify(schema));
  const claude = await cli(["claude", "--allow", "none", "--output-schema", path, "--prompt", "hello", "--print-command"]);
  assert.equal(claude.code, 0);
  assert.match(claude.stdout, /--tools '' --strict-mcp-config --disable-slash-commands --setting-sources '' --no-chrome/);
  assert.match(claude.stdout, /^printf %s hello \| CLAUDE_CODE_DISABLE_FILE_MENTIONS=1 /);
  assert.match(claude.stdout, /--json-schema '\{"type":"object"/);

  const codex = await cli(["codex", "--allow", "none", "--output-schema", path, "--prompt", "hello", "--print-command"]);
  assert.equal(codex.code, 0);
  assert.match(codex.stdout, /--ignore-user-config --ignore-rules/);
  assert.match(codex.stdout, /--disable shell_tool/);
  assert.ok(codex.stdout.includes(`--output-schema ${path}`));
});

test("CLI rejects tool-free mode outside one-shot claude and codex runs", async () => {
  const cases: Array<[string[], RegExp]> = [
    [["gemini", "--allow", "none", "--prompt", "hello"], /--allow none is supported only by claude and codex/],
    [["claude", "--allow", "none", "--tmux", "--prompt", "hello"], /--allow none cannot be used with --tmux/],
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
  const scope = /--allow none can only be used with one-shot claude or codex runs/;
  const cases: Array<[string[], RegExp]> = [
    [["send", "headless-claude-x", "--allow", "none", "--prompt", "hello", "--print-command"], scope],
    [["run", "message", "some-run", "worker", "--allow", "none", "--prompt", "hello", "--print-command"], scope],
    [["--list", "--allow", "none"], scope],
    [["cron", "add", "gemini", "--every", "1h", "--allow", "none", "--prompt", "hello"], /--allow none is supported only by claude and codex/],
    [["cron", "add", "codex", "--every", "1h", "--allow", "none", "--profile", "work", "--prompt", "hello"], /--allow none cannot be used with --profile/],
  ];
  for (const [args, message] of cases) {
    const result = await cli(args);
    assert.equal(result.code, 2, args.join(" "));
    assert.match(result.stderr, message);
  }
});

test("headless config cannot make a role tool-free", () => {
  assert.throws(
    () => parseHeadlessConfig('[roles.worker]\nallow = "none"\n'),
    /allow at line 2 cannot be none/,
  );
});

test("CLI rejects output schemas outside local one-shot claude and codex runs", async () => {
  const path = schemaFile("scope.json", JSON.stringify(schema));
  const scope = /--output-schema can only be used with one-shot claude or codex runs/;
  const cases: Array<[string[], RegExp]> = [
    [["pi", "--output-schema", path, "--prompt", "hello", "--print-command"], scope],
    [["claude", "--output-schema", path, "--tmux", "--prompt", "hello", "--print-command"], scope],
    [["claude", "--output-schema", path, "--role", "worker", "--prompt", "hello", "--print-command"], scope],
    [["cron", "add", "claude", "--every", "1h", "--output-schema", path, "--prompt", "hello"], scope],
    [["claude", "--output-schema", path, "--docker", "--prompt", "hello", "--print-command"], /cannot be used with --docker or --modal/],
    [["claude", "--output-schema", `${path}.missing`, "--prompt", "hello", "--print-command"], /--output-schema file cannot be read/],
  ];
  for (const [args, message] of cases) {
    const result = await cli(args);
    assert.equal(result.code, 2, args.join(" "));
    assert.match(result.stderr, message);
  }
});
