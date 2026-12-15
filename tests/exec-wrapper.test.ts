import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runCli } from "../src/cli.ts";
import { cronPidPath, readCronJob } from "../src/cron.ts";
import {
  parseExecWrapper,
  resolveExecWrapper,
  wrapCommandWithExecWrapper,
} from "../src/exec-wrapper.ts";
import { registerNode } from "../src/runs.ts";

function writeExecutable(path: string, source: string): void {
  writeFileSync(path, source);
  chmodSync(path, 0o755);
}

test("parseExecWrapper and resolveExecWrapper parse quoted arguments and precedence", () => {
  assert.deepEqual(parseExecWrapper("/usr/local/bin/bwrap-wrap"), {
    command: "/usr/local/bin/bwrap-wrap",
    args: [],
    raw: "/usr/local/bin/bwrap-wrap",
    source: "flag",
  });

  assert.deepEqual(
    parseExecWrapper(`bwrap --ro-bind '/path with spaces' /app --setenv FOO "bar baz" --`),
    {
      command: "bwrap",
      args: ["--ro-bind", "/path with spaces", "/app", "--setenv", "FOO", "bar baz", "--"],
      raw: `bwrap --ro-bind '/path with spaces' /app --setenv FOO "bar baz" --`,
      source: "flag",
    },
  );

  assert.equal(resolveExecWrapper(undefined, {}), undefined);
  assert.equal(resolveExecWrapper(undefined, { HEADLESS_EXEC_WRAPPER: "   " }), undefined);
  assert.equal(
    resolveExecWrapper("/flag/wrap", { HEADLESS_EXEC_WRAPPER: "/env/wrap" })?.command,
    "/flag/wrap",
  );
  assert.equal(
    resolveExecWrapper(undefined, { HEADLESS_EXEC_WRAPPER: "/env/wrap --opt" })?.source,
    "env",
  );

  assert.throws(() => parseExecWrapper("   ", "flag"), /--exec-wrapper cannot be empty/);
  assert.throws(() => parseExecWrapper("bwrap 'unterminated", "flag"), /unterminated quote in --exec-wrapper/);
  assert.throws(() => resolveExecWrapper("", { HEADLESS_EXEC_WRAPPER: "/env/wrap" }), /--exec-wrapper cannot be empty/);
});

test("wrapCommandWithExecWrapper prefixes command while preserving env and stdin", () => {
  const wrapper = parseExecWrapper("bwrap --ro-bind / / --");
  const wrapped = wrapCommandWithExecWrapper(
    {
      command: "codex",
      args: ["exec", "-"],
      env: { FOO: "bar" },
      stdinFile: "/tmp/prompt.txt",
    },
    wrapper,
  );
  assert.deepEqual(wrapped, {
    command: "bwrap",
    args: ["--ro-bind", "/", "/", "--", "codex", "exec", "-"],
    env: { FOO: "bar" },
    stdinFile: "/tmp/prompt.txt",
  });
});

test("CLI --print-command reflects --exec-wrapper and HEADLESS_EXEC_WRAPPER across local and tmux runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "headless-exec-wrapper-print-"));
  try {
    const promptFile = join(dir, "prompt.txt");
    writeFileSync(promptFile, "hello from file\n");

    const flagOut: string[] = [];
    assert.equal(
      await runCli(
        ["opencode", "--exec-wrapper", "bwrap --ro-bind / / --", "--prompt", "hi", "--print-command"],
        { env: { HOME: dir, HEADLESS_EXEC_WRAPPER: "/ignored/env-wrap" }, stdout: (t) => flagOut.push(t) },
      ),
      0,
    );
    assert.match(flagOut.join(""), /^bwrap --ro-bind \/ \/ -- opencode run --format json /);

    const envOut: string[] = [];
    assert.equal(
      await runCli(["codex", "--prompt-file", promptFile, "--print-command"], {
        env: { HOME: dir, HEADLESS_EXEC_WRAPPER: "/opt/bwrap-codex --unshare-pid" },
        stdout: (t) => envOut.push(t),
      }),
      0,
    );
    assert.match(envOut.join(""), /^\/opt\/bwrap-codex --unshare-pid codex /);
    assert.match(envOut.join(""), new RegExp(`< ${promptFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n$`));

    const tmuxOut: string[] = [];
    assert.equal(
      await runCli(
        ["opencode", "--tmux", "--exec-wrapper", "/opt/bwrap-wrap --", "--prompt", "hi", "--print-command"],
        { env: { HOME: dir }, stdout: (t) => tmuxOut.push(t) },
      ),
      0,
    );
    assert.match(tmuxOut.join(""), /\/opt\/bwrap-wrap -- opencode /);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("CLI executes agent through --exec-wrapper preserving argv, stdin-file, work-dir, and command env", async () => {
  const dir = mkdtempSync(join(tmpdir(), "headless-exec-wrapper-run-"));
  try {
    const workDir = join(dir, "work");
    const binDir = join(dir, "bin");
    mkdirSync(workDir);
    mkdirSync(binDir);
    const traceFile = join(dir, "wrapper-trace.txt");
    const promptFile = join(dir, "prompt.txt");
    writeFileSync(promptFile, "prompt over stdin");

    const fakeOpencode = join(binDir, "opencode");
    writeExecutable(
      fakeOpencode,
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then echo "1.14.25"; exit 0; fi',
        'printf \'{"type":"text","part":{"text":"wrapped-ok"}}\n\'',
        "",
      ].join("\n"),
    );

    const wrapperScript = join(workDir, "wrap.sh");
    writeExecutable(
      wrapperScript,
      [
        "#!/bin/sh",
        `{ printf 'CWD=%s\n' "$(pwd)"; printf 'CFG=%s\n' "$OPENCODE_CONFIG_CONTENT"; printf 'ARGS=%s\n' "$*"; } > "${traceFile}"`,
        'exec "$@"',
        "",
      ].join("\n"),
    );

    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(
      ["opencode", "--work-dir", workDir, "--allow", "read-only", "--exec-wrapper", "./wrap.sh", "--prompt", "hello"],
      {
        env: { HOME: dir, PATH: `${binDir}:${process.env.PATH ?? ""}` },
        stdout: (t) => stdout.push(t),
        stderr: (t) => stderr.push(t),
      },
    );

    assert.equal(code, 0, stderr.join(""));
    assert.equal(stdout.join("").trim(), "wrapped-ok");
    const trace = readFileSync(traceFile, "utf8");
    assert.match(trace, new RegExp(`^CWD=${workDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
    assert.match(trace, /^CFG=\{"permission":/m);
    assert.match(trace, /^ARGS=opencode run --format json /m);

    // Also verify stdinFile forwarding with codex via HEADLESS_EXEC_WRAPPER
    const stdinCapture = join(dir, "stdin-capture.txt");
    const fakeCodex = join(binDir, "codex");
    writeExecutable(
      fakeCodex,
      [
        "#!/bin/sh",
        `cat > "${stdinCapture}"`,
        'printf \'{"type":"item.completed","item":{"type":"agent_message","text":"codex-wrapped"}}\n\'',
        "",
      ].join("\n"),
    );
    const codexStdout: string[] = [];
    const codexCode = await runCli(["codex", "--prompt-file", promptFile], {
      env: {
        HOME: dir,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        HEADLESS_EXEC_WRAPPER: wrapperScript,
        OPENAI_API_KEY: "test-key",
        HEADLESS_BILLING: "api",
      },
      stdout: (t) => codexStdout.push(t),
      stderr: (t) => stderr.push(t),
    });
    assert.equal(codexCode, 0, stderr.join(""));
    assert.equal(codexStdout.join("").trim(), "codex-wrapped");
    assert.equal(readFileSync(stdinCapture, "utf8"), "prompt over stdin");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("CLI validates --exec-wrapper existence, syntax, mutual exclusions, and non-run subcommands", async () => {
  const dir = mkdtempSync(join(tmpdir(), "headless-exec-wrapper-validate-"));
  try {
    const runErr = async (argv: string[], env: Record<string, string | undefined> = {}) => {
      const stderr: string[] = [];
      const stdout: string[] = [];
      const code = await runCli(argv, {
        env: { HOME: dir, PATH: process.env.PATH, ...env },
        stdout: (t) => stdout.push(t),
        stderr: (t) => stderr.push(t),
      });
      return { code, stdout: stdout.join(""), stderr: stderr.join("") };
    };

    const missing = await runErr(["opencode", "--exec-wrapper", "/definitely/missing/bwrap", "--prompt", "hi"]);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /exec wrapper not found: \/definitely\/missing\/bwrap/);

    const withDockerFlag = await runErr([
      "opencode",
      "--docker",
      "--exec-wrapper",
      "bwrap --",
      "--prompt",
      "hi",
      "--print-command",
    ]);
    assert.equal(withDockerFlag.code, 2);
    assert.match(withDockerFlag.stderr, /--exec-wrapper cannot be used with --docker or --modal/);

    const withModalEnv = await runErr(
      ["opencode", "--modal", "--prompt", "hi", "--print-command"],
      { HEADLESS_EXEC_WRAPPER: "bwrap --" },
    );
    assert.equal(withModalEnv.code, 2);
    assert.match(withModalEnv.stderr, /HEADLESS_EXEC_WRAPPER cannot be used with --docker or --modal/);

    // Blank HEADLESS_EXEC_WRAPPER disables inherited wrapper so --docker works.
    const clearedForDocker = await runErr(
      ["opencode", "--docker", "--prompt", "hi", "--print-command"],
      { HEADLESS_EXEC_WRAPPER: "" },
    );
    assert.equal(clearedForDocker.code, 0, clearedForDocker.stderr);

    const onCheckFlag = await runErr(["--check", "--exec-wrapper", "bwrap --"]);
    assert.equal(onCheckFlag.code, 2);
    assert.match(onCheckFlag.stderr, /--exec-wrapper can only be used with agent runs or cron add/);

    // Env wrapper does not break non-execution commands like --check.
    const onCheckEnv = await runErr(["--check"], {
      PATH: dir,
      HEADLESS_EXEC_WRAPPER: "/nonexistent/wrapper",
    });
    assert.equal(onCheckEnv.code, 0, onCheckEnv.stderr);

    // Value containing --sdk-format must not trigger SDK JSON error output.
    const sdkLookalike = await runErr([
      "opencode",
      "--exec-wrapper",
      "wrapper --sdk-format json",
      "--prompt",
      "hi",
      "--print-command",
    ]);
    assert.equal(sdkLookalike.code, 0, sdkLookalike.stderr);
    assert.match(sdkLookalike.stdout, /^wrapper --sdk-format json opencode /);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("cron add accepts, persists, redacts, and validates --exec-wrapper", async () => {
  const dir = mkdtempSync(join(tmpdir(), "headless-exec-wrapper-cron-"));
  try {
    const cronDir = join(dir, "cron");
    mkdirSync(cronDir, { recursive: true });
    const env = { HOME: dir, HEADLESS_CRON_DIR: cronDir };
    writeFileSync(cronPidPath(env), `${process.pid}\n`);

    const addStdout: string[] = [];
    const addStderr: string[] = [];
    const addCode = await runCli(
      [
        "cron",
        "add",
        "opencode",
        "--name",
        "wrapped-job",
        "--every",
        "5m",
        "--exec-wrapper",
        "/opt/bwrap-wrap --secret-path /srv/keys --",
        "--prompt",
        "check status",
      ],
      { env, stdout: (t) => addStdout.push(t), stderr: (t) => addStderr.push(t) },
    );
    assert.equal(addCode, 0, addStderr.join(""));

    const job = readCronJob(env, "wrapped-job");
    assert.ok(job);
    const idx = job.command.args.indexOf("--exec-wrapper");
    assert.ok(idx >= 0);
    assert.equal(job.command.args[idx + 1], "/opt/bwrap-wrap --secret-path /srv/keys --");

    const viewStdout: string[] = [];
    const viewCode = await runCli(["cron", "view", "wrapped-job", "--sdk-format", "json"], {
      env,
      stdout: (t) => viewStdout.push(t),
    });
    assert.equal(viewCode, 0);
    const viewData = JSON.parse(viewStdout.join("")) as { data: { job: { command: { args: string[] } } } };
    const redactedIdx = viewData.data.job.command.args.indexOf("--exec-wrapper");
    assert.ok(redactedIdx >= 0);
    assert.equal(viewData.data.job.command.args[redactedIdx + 1], "<redacted>");
    assert.doesNotMatch(viewStdout.join(""), /\/srv\/keys/);

    const conflictErr: string[] = [];
    const conflictCode = await runCli(
      [
        "cron",
        "add",
        "opencode",
        "--every",
        "5m",
        "--docker",
        "--exec-wrapper",
        "bwrap --",
        "--prompt",
        "hi",
      ],
      { env, stderr: (t) => conflictErr.push(t) },
    );
    assert.equal(conflictCode, 2);
    assert.match(conflictErr.join(""), /--exec-wrapper cannot be used with --docker or --modal/);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("run message honors HEADLESS_EXEC_WRAPPER when executing a stored node", async () => {
  const dir = mkdtempSync(join(tmpdir(), "headless-exec-wrapper-run-node-"));
  try {
    const binDir = join(dir, "bin");
    mkdirSync(binDir);
    const markerFile = join(dir, "wrapped-node.txt");
    const fakeOpencode = join(binDir, "opencode");
    writeExecutable(
      fakeOpencode,
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then echo "1.14.25"; exit 0; fi',
        'printf \'{"type":"text","part":{"text":"node-done"}}\n\'',
        "",
      ].join("\n"),
    );
    const wrapper = join(binDir, "node-wrap.sh");
    writeExecutable(
      wrapper,
      [
        "#!/bin/sh",
        `printf '%s\n' "$1" > "${markerFile}"`,
        'exec "$@"',
        "",
      ].join("\n"),
    );

    const env = {
      HOME: dir,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      HEADLESS_EXEC_WRAPPER: wrapper,
    };
    registerNode(env, {
      runId: "r-wrap",
      nodeId: "worker-1",
      role: "worker",
      agent: "opencode",
      coordination: "oneshot",
      status: "idle",
      dependsOn: [],
      planned: true,
      allow: "yolo",
      workDir: dir,
    });

    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(["run", "message", "r-wrap", "worker-1", "--prompt", "do task"], {
      env,
      stdout: (t) => stdout.push(t),
      stderr: (t) => stderr.push(t),
    });
    assert.equal(code, 0, stderr.join(""));
    assert.equal(readFileSync(markerFile, "utf8").trim(), "opencode");
    assert.match(stdout.join(""), /node-done/);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
