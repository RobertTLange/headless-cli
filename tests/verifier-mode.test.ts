import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildAgentCommand } from "../src/agents.ts";
import { runCli } from "../src/cli.ts";
import { prepareAntigravityIsolatedRuntime, prepareAntigravityReadOnlyRuntime } from "../src/mcp.ts";

test("forwards repeatable --add-dir natively across supported agents", () => {
  const dirs = ["/tests", "/tmp/digest"];

  assert.ok(
    buildAgentCommand("antigravity", { prompt: "hi", addDirs: dirs }, {}).args.join(" ").includes(
      "--add-dir /tests --add-dir /tmp/digest",
    ),
  );
  assert.ok(
    buildAgentCommand("claude", { prompt: "hi", addDirs: dirs }, {}).args.join(" ").includes(
      "--add-dir /tests --add-dir /tmp/digest",
    ),
  );
  assert.ok(
    buildAgentCommand("codex", { prompt: "hi", addDirs: dirs }, {}).args.join(" ").includes(
      "--add-dir /tests --add-dir /tmp/digest",
    ),
  );
  assert.ok(
    buildAgentCommand("gemini", { prompt: "hi", addDirs: dirs }, {}).args.join(" ").includes(
      "--include-directories /tests --include-directories /tmp/digest",
    ),
  );
  assert.throws(
    () => buildAgentCommand("cursor", { prompt: "hi", addDirs: dirs }, {}),
    /--add-dir is supported only by/,
  );
});

test("supports --isolated across antigravity, claude, and codex", () => {
  const agy = buildAgentCommand("antigravity", { prompt: "hi", isolated: true }, {});
  assert.ok(agy.args.includes("--no-server"));
  assert.ok(agy.args.includes("--disable-slash-commands"));
  assert.ok(agy.args.includes("--dangerously-skip-permissions"));

  const claude = buildAgentCommand("claude", { prompt: "hi", isolated: true }, {});
  assert.ok(claude.args.includes("--disable-slash-commands"));
  assert.ok(claude.args.includes("--no-session-persistence"));
  assert.equal(claude.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");

  const codex = buildAgentCommand("codex", { prompt: "hi", isolated: true }, {});
  assert.ok(codex.args.includes("--ephemeral"));
  assert.ok(codex.args.includes("--ignore-user-config"));
  assert.ok(codex.args.includes("--ignore-rules"));

  assert.throws(
    () => buildAgentCommand("antigravity", { prompt: "hi", isolated: true, sessionAlias: "s" }, {}),
    /--isolated cannot be used with --session/,
  );
});

test("antigravity read-only runtime guard enforces workDir + addDirs containment and denies mutations", () => {
  const dir = mkdtempSync(join(tmpdir(), "headless-ro-guard-"));
  try {
    const workDir = join(dir, "work");
    const extraDir = join(dir, "tests");
    const secretDir = join(dir, "secret");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(extraDir, { recursive: true });
    mkdirSync(secretDir, { recursive: true });
    writeFileSync(join(workDir, "plot.png"), "png");
    writeFileSync(join(extraDir, "rubric.md"), "rubric");
    writeFileSync(join(secretDir, "creds.txt"), "secret");

    const runtime = prepareAntigravityReadOnlyRuntime({ HOME: dir }, workDir, [extraDir]);
    try {
      const settingsPath = runtime.patch.antigravitySettingsFile;
      assert.ok(settingsPath);
      const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
        permissions: { allow: string[]; deny: string[] };
      };
      assert.ok(settings.permissions.allow.includes("read_file(*)"));
      assert.ok(settings.permissions.deny.includes("write_file(*)"));
      assert.ok(settings.permissions.deny.includes("run_command(*)"));

      const hooksPath = join(runtime.commandEnv.HOME!, ".gemini", "config", "hooks.json");
      const hooks = JSON.parse(readFileSync(hooksPath, "utf8")) as {
        "headless-read-only": { PreToolUse: Array<{ hooks: Array<{ command: string }> }> };
      };
      const cmd = hooks["headless-read-only"].PreToolUse[0]!.hooks[0]!.command;
      const guardPath = cmd.split(" ").pop()!.replace(/^'|'$/g, "");

      const ask = (toolCall: Record<string, unknown>): { decision: string } => {
        const out = execFileSync(process.execPath, [guardPath], {
          input: JSON.stringify({ toolCall }),
          encoding: "utf8",
        });
        return JSON.parse(out) as { decision: string };
      };

      assert.equal(ask({ name: "read_file", args: { Path: join(workDir, "plot.png") } }).decision, "allow");
      assert.equal(ask({ name: "read_file", args: { Path: join(extraDir, "rubric.md") } }).decision, "allow");
      assert.equal(ask({ name: "read_file", args: { Path: join(secretDir, "creds.txt") } }).decision, "deny");
      assert.equal(ask({ name: "write_file", args: { Path: join(workDir, "a.txt") } }).decision, "deny");
      assert.equal(ask({ name: "run_command", args: { CommandLine: "rm -rf /" } }).decision, "deny");
      assert.equal(ask({ name: "finish", args: {} }).decision, "allow");
    } finally {
      runtime.cleanup();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI accepts --add-dir and --isolated and rejects invalid combinations", async () => {
  const stdout: string[] = [];
  const code = await runCli(
    [
      "antigravity",
      "--allow",
      "read-only",
      "--add-dir",
      "/tmp",
      "--isolated",
      "--prompt",
      "inspect",
      "--print-command",
    ],
    { stdout: (t) => stdout.push(t) },
  );
  assert.equal(code, 0);
  const printed = stdout.join("");
  assert.match(printed, /--add-dir \/tmp/);
  assert.match(printed, /--no-server/);
  assert.match(printed, /--disable-slash-commands/);

  const err: string[] = [];
  const bad = await runCli(["antigravity", "--isolated", "--tmux", "--prompt", "hi"], {
    stderr: (t) => err.push(t),
  });
  assert.equal(bad, 2);
  assert.match(err.join(""), /--isolated cannot be used with --tmux/);

  const isoDir = mkdtempSync(join(tmpdir(), "headless-iso-"));
  try {
    const rt = prepareAntigravityIsolatedRuntime({ HOME: isoDir }, isoDir);
    try {
      assert.ok(rt.commandEnv.HOME && rt.commandEnv.HOME !== isoDir);
    } finally {
      rt.cleanup();
    }
  } finally {
    rmSync(isoDir, { recursive: true, force: true });
  }
});
