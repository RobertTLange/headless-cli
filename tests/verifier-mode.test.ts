import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { buildAgentCommand, buildInteractiveAgentCommand } from "../src/agents.ts";
import { runWithBilling } from "../src/billing-run.ts";
import { runCli } from "../src/cli.ts";
import {
  prepareAntigravityIsolatedRuntime,
  prepareAntigravityReadOnlyRuntime,
  prepareCodexIsolatedRuntime,
} from "../src/mcp.ts";

function extractGuardPath(hookCmd: string): string {
  const match = hookCmd.match(/(\S+read-only-guard\.mjs)(?:["'])?$/);
  assert.ok(match, `expected guard script path in hook command: ${hookCmd}`);
  return match[1]!.replace(/^['"]|['"]$/g, "");
}

test("forwards repeatable --add-dir natively across supported agents including codex resume", () => {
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
  const codexFresh = buildAgentCommand("codex", { prompt: "hi", addDirs: dirs }, {});
  assert.ok(codexFresh.args.indexOf("--add-dir") < codexFresh.args.indexOf("exec"));
  assert.ok(codexFresh.args.join(" ").includes("--add-dir /tests --add-dir /tmp/digest exec"));

  const codexResume = buildAgentCommand(
    "codex",
    { prompt: "continue", addDirs: dirs, sessionMode: "resume", sessionId: "thr_123" },
    {},
  );
  assert.ok(codexResume.args.indexOf("--add-dir") < codexResume.args.indexOf("exec"));
  assert.ok(codexResume.args.join(" ").includes("--add-dir /tests --add-dir /tmp/digest exec resume"));

  assert.ok(
    buildAgentCommand("gemini", { prompt: "hi", addDirs: dirs }, {}).args.join(" ").includes(
      "--include-directories /tests --include-directories /tmp/digest",
    ),
  );
  assert.throws(
    () => buildAgentCommand("cursor", { prompt: "hi", addDirs: dirs }, {}),
    /--add-dir is supported only by/,
  );
  assert.throws(
    () => buildAgentCommand("antigravity", { prompt: "hi", allow: "none", addDirs: dirs }, {}),
    /--add-dir cannot be used with --allow none or --allow mcp/,
  );
  assert.throws(
    () => buildAgentCommand("claude", { prompt: "hi", allow: "mcp", mcpConfigFile: "/tmp/m.json", addDirs: dirs }, {}),
    /--add-dir cannot be used with --allow none or --allow mcp/,
  );
  assert.throws(
    () => buildInteractiveAgentCommand("antigravity", { prompt: "hi", addDirs: dirs }, {}),
    /--add-dir cannot be used with --tmux/,
  );
});

test("supports --isolated across antigravity, claude, and codex with full isolation flags", () => {
  const agy = buildAgentCommand("antigravity", { prompt: "hi", isolated: true }, {});
  assert.ok(agy.args.includes("--no-server"));
  assert.ok(agy.args.includes("--disable-slash-commands"));
  assert.ok(agy.args.includes("--dangerously-skip-permissions"));

  const claude = buildAgentCommand("claude", { prompt: "hi", isolated: true }, {});
  assert.ok(claude.args.includes("--strict-mcp-config"));
  assert.ok(claude.args.includes("--disable-slash-commands"));
  assert.ok(claude.args.includes("--setting-sources"));
  assert.ok(claude.args.includes("--no-chrome"));
  assert.ok(claude.args.includes("--no-session-persistence"));
  assert.equal(claude.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
  const claudeSettingsIdx = claude.args.indexOf("--settings");
  assert.notEqual(claudeSettingsIdx, -1);
  assert.deepEqual(JSON.parse(claude.args[claudeSettingsIdx + 1]!), { autoMemoryEnabled: false });

  const codex = buildAgentCommand("codex", { prompt: "hi", isolated: true }, {});
  assert.ok(codex.args.includes("--no-daemon"));
  assert.ok(codex.args.indexOf("--no-daemon") < codex.args.indexOf("exec"));
  assert.ok(codex.args.includes("--ephemeral"));
  assert.ok(codex.args.includes("--ignore-user-config"));
  assert.ok(codex.args.includes("--ignore-rules"));
  assert.ok(codex.args.join(" ").includes("--disable hooks"));
  assert.ok(codex.args.join(" ").includes("--disable plugins"));
  assert.ok(codex.args.join(" ").includes("--disable memories"));

  assert.throws(
    () => buildAgentCommand("gemini", { prompt: "hi", isolated: true }, {}),
    /--isolated is supported only by/,
  );
  assert.throws(
    () => buildAgentCommand("codex", { prompt: "hi", isolated: true, profile: "work" }, {}),
    /--isolated cannot be used with --profile/,
  );
  assert.throws(
    () => buildAgentCommand("antigravity", { prompt: "hi", isolated: true, sessionAlias: "s" }, {}),
    /--isolated cannot be used with --session/,
  );
  assert.throws(
    () => buildInteractiveAgentCommand("claude", { prompt: "hi", isolated: true }, {}),
    /--isolated cannot be used with --tmux/,
  );
});

test("antigravity read-only runtime guard enforces containment, blocks shadowing/symlinks, and scopes settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "headless-ro-guard-"));
  try {
    const workDir = join(dir, "work");
    const siblingDir = join(dir, "work2");
    const extraDir = join(dir, "tests");
    const secretDir = join(dir, "secret");
    const appDir = join(dir, ".gemini", "antigravity-cli");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    mkdirSync(extraDir, { recursive: true });
    mkdirSync(secretDir, { recursive: true });
    mkdirSync(join(appDir, "media_cas"), { recursive: true });
    mkdirSync(join(appDir, "worktrees"), { recursive: true });
    writeFileSync(join(appDir, "antigravity-oauth-token"), "oauth-token");
    writeFileSync(join(appDir, "conversation_summaries.db-wal"), "private-wal");
    writeFileSync(join(appDir, "media_cas", "screenshot.png"), "private-png");
    writeFileSync(join(workDir, "plot.png"), "png");
    writeFileSync(join(siblingDir, "leak.txt"), "sibling");
    writeFileSync(join(extraDir, "rubric.md"), "rubric");
    writeFileSync(join(secretDir, "creds.txt"), "secret");
    if (process.platform !== "win32") {
      symlinkSync(join(secretDir, "creds.txt"), join(workDir, "escape-link.txt"));
    }

    const runtime = prepareAntigravityReadOnlyRuntime({ HOME: dir }, workDir, [extraDir], {
      captureUsage: true,
    });
    try {
      const overlayAppDir = join(runtime.commandEnv.HOME!, ".gemini", "antigravity-cli");
      assert.equal(readFileSync(join(overlayAppDir, "antigravity-oauth-token"), "utf8"), "oauth-token");
      assert.ok(!lstatSync(join(overlayAppDir, "antigravity-oauth-token")).isSymbolicLink());
      assert.ok(!existsSync(join(overlayAppDir, "conversation_summaries.db-wal")));
      assert.ok(!existsSync(join(overlayAppDir, "media_cas")));
      assert.ok(!existsSync(join(overlayAppDir, "worktrees")));

      const settingsPath = runtime.patch.antigravitySettingsFile;
      assert.ok(settingsPath);
      const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
        permissions: { allow: string[]; deny: string[] };
        statusLine?: { type: string; command: string; enabled: boolean };
      };
      const workReal = realpathSync(workDir).replace(/\\/g, "/");
      const extraReal = realpathSync(extraDir).replace(/\\/g, "/");
      assert.ok(!settings.permissions.allow.includes("read_file(*)"));
      assert.ok(settings.permissions.allow.includes(`read_file(${workReal}/**)`));
      assert.ok(settings.permissions.allow.includes(`read_file(${extraReal}/**)`));
      assert.ok(settings.permissions.allow.includes(`view_file_outline(${workReal}/**)`));
      assert.ok(settings.permissions.allow.includes(`view_code_item(${workReal}/**)`));
      assert.ok(settings.permissions.deny.includes("write_file(*)"));
      assert.ok(settings.permissions.deny.includes("run_command(*)"));
      assert.ok(settings.permissions.deny.includes("call_mcp_tool(*)"));
      assert.ok(settings.permissions.deny.includes("read_url(*)"));
      assert.ok(settings.permissions.deny.includes("browser_scroll(*)"));
      if (process.platform !== "win32") {
        assert.equal(settings.statusLine?.type, "command");
        assert.equal(settings.statusLine?.enabled, true);
        assert.ok(runtime.commandEnv.HEADLESS_ANTIGRAVITY_USAGE_FILE);
        assert.equal(typeof runtime.readUsageTrace, "function");
      }

      const stepFile = join(overlayAppDir, "brain", "conv-1", ".system_generated", "steps", "1", "output.txt");
      mkdirSync(join(overlayAppDir, "brain", "conv-1", ".system_generated", "steps", "1"), { recursive: true });
      writeFileSync(stepFile, "step output");

      const hooksPath = join(runtime.commandEnv.HOME!, ".gemini", "config", "hooks.json");
      const hooks = JSON.parse(readFileSync(hooksPath, "utf8")) as {
        "headless-read-only": { PreToolUse: Array<{ hooks: Array<{ command: string }> }> };
      };
      const guardPath = extractGuardPath(hooks["headless-read-only"].PreToolUse[0]!.hooks[0]!.command);

      const ask = (payload: string | Record<string, unknown>): { decision: string } => {
        const input = typeof payload === "string" ? payload : JSON.stringify({ toolCall: payload });
        const out = execFileSync(process.execPath, [guardPath], { input, encoding: "utf8" });
        return JSON.parse(out) as { decision: string };
      };

      assert.equal(ask({ name: "read_file", args: { Path: join(workDir, "plot.png") } }).decision, "allow");
      assert.equal(ask({ name: "read_file", args: { Path: "plot.png" } }).decision, "allow");
      assert.equal(ask({ name: "read_file", args: { Path: join(extraDir, "rubric.md") } }).decision, "allow");
      assert.equal(ask({ name: "read_file", args: { Path: stepFile } }).decision, "allow");
      assert.equal(ask({ name: "list_dir", args: { DirectoryPath: workDir } }).decision, "allow");
      assert.equal(ask({ name: "grep_search", args: { SearchPath: extraDir, Query: "rubric" } }).decision, "allow");
      assert.equal(ask({ name: "find_by_name", args: { SearchDirectory: workDir } }).decision, "allow");
      assert.equal(ask({ name: "view_file_outline", args: { AbsolutePath: join(workDir, "plot.png") } }).decision, "allow");
      assert.equal(ask({ name: "view_code_item", args: { File: join(extraDir, "rubric.md") } }).decision, "allow");

      // Parameter shadowing bypass attempts must all be denied.
      assert.equal(
        ask({ name: "list_dir", args: { Path: ".", DirectoryPath: secretDir } }).decision,
        "deny",
      );
      assert.equal(
        ask({ name: "grep_search", args: { Path: ".", SearchPath: secretDir, Query: "secret" } }).decision,
        "deny",
      );
      assert.equal(
        ask({ name: "read_file", args: { Path: join(workDir, "plot.png"), AbsolutePath: join(secretDir, "creds.txt") } }).decision,
        "deny",
      );
      assert.equal(
        ask({ name: "read_file", args: { Path: join(workDir, "plot.png"), file_path: join(secretDir, "creds.txt") } }).decision,
        "deny",
      );

      // Sibling prefix, outside root, symlink escape, nonexistent, malformed JSON, and mutations must be denied.
      assert.equal(ask({ name: "read_file", args: { Path: join(siblingDir, "leak.txt") } }).decision, "deny");
      assert.equal(ask({ name: "read_file", args: { Path: join(secretDir, "creds.txt") } }).decision, "deny");
      if (process.platform !== "win32") {
        assert.equal(ask({ name: "read_file", args: { Path: join(workDir, "escape-link.txt") } }).decision, "deny");
      }
      assert.equal(ask({ name: "read_file", args: { Path: join(workDir, "missing.txt") } }).decision, "deny");
      assert.equal(ask("{bad-json").decision, "deny");
      assert.equal(ask({ name: "write_file", args: { Path: join(workDir, "a.txt") } }).decision, "deny");
      assert.equal(ask({ name: "run_command", args: { CommandLine: "rm -rf /" } }).decision, "deny");
      assert.equal(ask({ name: "finish", args: {} }).decision, "allow");
    } finally {
      runtime.cleanup();
    }
    assert.ok(!existsSync(runtime.commandEnv.HOME!));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isolated overlays isolate personal state without write-through or no-op PreToolUse hooks", () => {
  const dir = mkdtempSync(join(tmpdir(), "headless-iso-overlay-"));
  try {
    const agyAppDir = join(dir, ".gemini", "antigravity-cli");
    mkdirSync(join(agyAppDir, "media_cas"), { recursive: true });
    writeFileSync(join(agyAppDir, "antigravity-oauth-token"), "orig-token");
    writeFileSync(join(agyAppDir, "conversation_summaries.db-wal"), "private-wal");
    writeFileSync(join(agyAppDir, "media_cas", "shot.png"), "png");

    const agyRt = prepareAntigravityIsolatedRuntime({ HOME: dir }, dir);
    try {
      const overlayHome = agyRt.commandEnv.HOME!;
      assert.notEqual(overlayHome, dir);
      const overlayToken = join(overlayHome, ".gemini", "antigravity-cli", "antigravity-oauth-token");
      assert.equal(readFileSync(overlayToken, "utf8"), "orig-token");
      writeFileSync(overlayToken, "mutated-in-overlay");
      assert.equal(readFileSync(join(agyAppDir, "antigravity-oauth-token"), "utf8"), "orig-token");
      assert.ok(!existsSync(join(overlayHome, ".gemini", "antigravity-cli", "media_cas")));
      assert.ok(!existsSync(join(overlayHome, ".gemini", "antigravity-cli", "conversation_summaries.db-wal")));
      assert.deepEqual(JSON.parse(readFileSync(join(overlayHome, ".gemini", "config", "hooks.json"), "utf8")), {});
    } finally {
      agyRt.cleanup();
    }
    assert.ok(!existsSync(agyRt.commandEnv.HOME!));

    const codexDir = join(dir, ".codex");
    mkdirSync(join(codexDir, "skills"), { recursive: true });
    writeFileSync(join(codexDir, "auth.json"), '{"token":"secret"}');
    writeFileSync(join(codexDir, "hooks.json"), '{"hooks":[]}');
    writeFileSync(join(codexDir, "memories_1.sqlite"), "private");
    writeFileSync(join(codexDir, "AGENTS.md"), "personal instructions");

    const codexRt = prepareCodexIsolatedRuntime({ HOME: dir }, dir);
    try {
      const isolatedCodexHome = codexRt.commandEnv.CODEX_HOME!;
      assert.notEqual(isolatedCodexHome, codexDir);
      assert.equal(readFileSync(join(isolatedCodexHome, "auth.json"), "utf8"), '{"token":"secret"}');
      assert.equal(readFileSync(join(isolatedCodexHome, "config.toml"), "utf8"), "");
      assert.ok(!existsSync(join(isolatedCodexHome, "skills")));
      assert.ok(!existsSync(join(isolatedCodexHome, "hooks.json")));
      assert.ok(!existsSync(join(isolatedCodexHome, "memories_1.sqlite")));
      assert.ok(!existsSync(join(isolatedCodexHome, "AGENTS.md")));
    } finally {
      codexRt.cleanup();
    }
    assert.ok(!existsSync(codexRt.commandEnv.CODEX_HOME!));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("antigravity read-only sessionState preserve keeps brain/conversations for --session", () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "headless-ro-session-"));
  try {
    const appDir = join(dir, ".gemini", "antigravity-cli");
    mkdirSync(join(appDir, "conversations"), { recursive: true });
    mkdirSync(join(appDir, "media_cas"), { recursive: true });
    writeFileSync(join(appDir, "conversations", "c1.json"), '{"id":"c1"}');
    writeFileSync(join(appDir, "media_cas", "shot.png"), "private");

    const rt = prepareAntigravityReadOnlyRuntime({ HOME: dir }, dir, undefined, { sessionState: "preserve" });
    try {
      const overlayAppDir = join(rt.commandEnv.HOME!, ".gemini", "antigravity-cli");
      assert.equal(
        realpathSync(join(overlayAppDir, "conversations")),
        realpathSync(join(appDir, "conversations")),
      );
      assert.ok(!existsSync(join(overlayAppDir, "media_cas")));
    } finally {
      rt.cleanup();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("billing capacity retry under --isolated replays fresh instead of resuming ephemeral session", async () => {
  const seenOptions: Array<{ sessionMode?: string; sessionId?: string; isolated?: boolean }> = [];
  let attempt = 0;
  const run = await runWithBilling({
    agent: "codex",
    mode: "subscription",
    env: {},
    options: { prompt: "check", isolated: true },
    sleep: async () => undefined,
    random: () => 0,
    execute: async (call) => {
      seenOptions.push({
        sessionMode: call.options.sessionMode,
        sessionId: call.options.sessionId,
        isolated: call.options.isolated,
      });
      attempt += 1;
      if (attempt === 1) {
        const line = `${JSON.stringify({ type: "thread.started", thread_id: "thr_ephemeral" })}\n${JSON.stringify({
          type: "turn.failed",
          error: { message: "Selected model is at capacity. Please try a different model." },
        })}\n`;
        call.observe(line);
        return { code: 1, stdout: line };
      }
      const ok = `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } })}\n`;
      call.observe(ok);
      return { code: 0, stdout: ok };
    },
  });

  assert.equal(run.result.code, 0);
  assert.equal(seenOptions.length, 2);
  assert.equal(seenOptions[1]?.sessionMode, undefined);
  assert.equal(seenOptions[1]?.sessionId, undefined);
  assert.equal(seenOptions[1]?.isolated, true);
});

test("CLI accepts --add-dir and --isolated, wires live overlays, and fails closed on invalid combinations", async () => {
  const dir = mkdtempSync(join(tmpdir(), "headless-verifier-cli-"));
  try {
    const extraDir = join(dir, "extra");
    const fakeHome = join(dir, "home");
    mkdirSync(extraDir, { recursive: true });
    mkdirSync(join(fakeHome, ".gemini", "antigravity-cli"), { recursive: true });
    mkdirSync(join(fakeHome, ".codex"), { recursive: true });
    writeFileSync(join(fakeHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "tok");
    writeFileSync(join(fakeHome, ".codex", "auth.json"), "{}");

    const stdout: string[] = [];
    const code = await runCli(
      [
        "antigravity",
        "--allow",
        "read-only",
        "--add-dir",
        extraDir,
        "--isolated",
        "--prompt",
        "inspect",
        "--print-command",
      ],
      { stdout: (t) => stdout.push(t) },
    );
    assert.equal(code, 0);
    const printed = stdout.join("");
    assert.ok(printed.includes(`--add-dir ${resolve(extraDir)}`) || printed.includes(resolve(extraDir)));
    assert.match(printed, /--no-server/);
    assert.match(printed, /--disable-slash-commands/);
    assert.doesNotMatch(printed, /--mode plan/);

    const cases: Array<[string[], RegExp]> = [
      [["antigravity", "--isolated", "--tmux", "--prompt", "hi"], /--isolated cannot be used with --tmux/],
      [["antigravity", "--isolated", "--docker", "--prompt", "hi"], /--isolated cannot be used with --docker or --modal/],
      [["antigravity", "--isolated", "--modal", "--prompt", "hi"], /--isolated cannot be used with --docker or --modal/],
      [["antigravity", "--isolated", "--session", "s", "--prompt", "hi"], /--isolated cannot be used with --session/],
      [["codex", "--isolated", "--profile", "p", "--prompt", "hi"], /--isolated cannot be used with --profile/],
      [["claude", "--isolated", "--run", "r1", "--role", "reviewer", "--prompt", "hi"], /--isolated cannot be used with session-coordinated --run/],
      [["antigravity", "--add-dir", extraDir, "--tmux", "--prompt", "hi"], /--add-dir cannot be used with --tmux/],
      [["antigravity", "--add-dir", extraDir, "--docker", "--prompt", "hi"], /--add-dir cannot be used with --docker or --modal/],
      [["antigravity", "--add-dir", extraDir, "--modal", "--prompt", "hi"], /--add-dir cannot be used with --docker or --modal/],
      [["antigravity", "--add-dir", extraDir, "--allow", "none", "--prompt", "hi"], /--add-dir cannot be used with --allow none or --allow mcp/],
      [["antigravity", "--allow", "read-only", "--docker", "--prompt", "hi"], /antigravity --allow read-only cannot be used with --docker or --modal/],
      [["cron", "add", "antigravity", "--every", "1h", "--isolated", "--prompt", "hi"], /--isolated cannot be scheduled/],
      [["cron", "add", "antigravity", "--every", "1h", "--add-dir", extraDir, "--prompt", "hi"], /--add-dir cannot be scheduled/],
      [["send", "s1", "--isolated", "--prompt", "hi"], /--isolated can only be used with one-shot/],
      [["send", "s1", "--add-dir", extraDir, "--prompt", "hi"], /--add-dir can only be used with one-shot/],
    ];
    for (const [argv, pattern] of cases) {
      const err: string[] = [];
      const bad = await runCli(argv, {
        env: { PATH: process.env.PATH, HOME: fakeHome },
        stderr: (t) => err.push(t),
      });
      assert.equal(bad, 2, `expected exit 2 for ${argv.join(" ")}`);
      assert.match(err.join(""), pattern, `unexpected stderr for ${argv.join(" ")}`);
    }

    if (process.platform !== "win32") {
      // Live stub-agy end-to-end execution for --allow read-only --add-dir
      const capturePath = join(dir, "agy-capture.json");
      const stubAgy = join(dir, "stub-agy");
      writeFileSync(
        stubAgy,
        [
          "#!/usr/bin/env node",
          'const fs = require("node:fs");',
          `fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ argv: process.argv.slice(2), home: process.env.HOME }));`,
          'console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok" } }));',
        ].join("\n"),
      );
      chmodSync(stubAgy, 0o755);

      const liveOut: string[] = [];
      const liveErr: string[] = [];
      const liveCode = await runCli(
        ["antigravity", "--allow", "read-only", "--add-dir", extraDir, "--work-dir", dir, "--prompt", "inspect"],
        {
          env: { PATH: process.env.PATH, HOME: fakeHome, AGY_CLI_BIN: stubAgy },
          stdout: (t) => liveOut.push(t),
          stderr: (t) => liveErr.push(t),
        },
      );
      assert.equal(liveCode, 0, liveErr.join(""));
      assert.equal(liveOut.join("").trim(), "ok");
      const captured = JSON.parse(readFileSync(capturePath, "utf8")) as { argv: string[]; home: string };
      assert.notEqual(captured.home, fakeHome);
      assert.ok(!existsSync(captured.home), "overlay HOME should be cleaned up after exit");
      assert.ok(captured.argv.includes("--no-server"));
      assert.ok(captured.argv.includes("--disable-slash-commands"));
      assert.ok(captured.argv.includes("--sandbox"));
      assert.ok(captured.argv.includes("--settings"));
      assert.ok(!captured.argv.includes("--mode"));

      // Live stub-codex end-to-end execution for --isolated
      const codexCapturePath = join(dir, "codex-capture.json");
      const stubCodex = join(dir, "stub-codex");
      writeFileSync(
        stubCodex,
        [
          "#!/usr/bin/env node",
          'const fs = require("node:fs");',
          `fs.writeFileSync(${JSON.stringify(codexCapturePath)}, JSON.stringify({ argv: process.argv.slice(2), codexHome: process.env.CODEX_HOME }));`,
          'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "isolated-ok" } }));',
        ].join("\n"),
      );
      chmodSync(stubCodex, 0o755);

      const codexOut: string[] = [];
      const codexErr: string[] = [];
      const codexCode = await runCli(["codex", "--isolated", "--prompt", "inspect"], {
        env: { PATH: process.env.PATH, HOME: fakeHome, CODEX_CLI_BIN: stubCodex },
        stdout: (t) => codexOut.push(t),
        stderr: (t) => codexErr.push(t),
      });
      assert.equal(codexCode, 0, codexErr.join(""));
      assert.equal(codexOut.join("").trim(), "isolated-ok");
      const codexCaptured = JSON.parse(readFileSync(codexCapturePath, "utf8")) as { argv: string[]; codexHome: string };
      assert.ok(codexCaptured.codexHome);
      assert.notEqual(codexCaptured.codexHome, join(fakeHome, ".codex"));
      assert.ok(!existsSync(codexCaptured.codexHome), "isolated CODEX_HOME should be cleaned up after exit");
      assert.ok(codexCaptured.argv.includes("--no-daemon"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
