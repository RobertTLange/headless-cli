import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildAgentCommand, buildInteractiveAgentCommand, getAgentConfig, waitTierForAgent } from "../src/agents.ts";
import { checkAgents } from "../src/check.ts";
import { runCli } from "../src/cli.ts";
import { parseHeadlessConfig } from "../src/config.ts";
import { cronPidPath, readCronJob } from "../src/cron.ts";
import { buildDockerAgentCommand, dockerSessionAgentHomeEnvNames } from "../src/docker.ts";
import {
  deriveNativeTranscriptActivity,
  indexNativeAssistantCompletion,
  resolveLatestNativeTranscripts,
  resolveNativeTranscript,
} from "../src/native-transcripts.ts";
import {
  extractAgentError,
  extractFinalMessage,
  extractNativeSessionId,
  extractUsageSummary,
  priceUsageSummary,
  stripSakanaPragmas,
} from "../src/output.ts";

function writeExecutable(path: string, source: string): void {
  writeFileSync(path, source);
  chmodSync(path, 0o755);
}

test("builds Sakana one-shot and interactive commands", () => {
  assert.deepEqual(buildAgentCommand("sakana", { prompt: "fix tests" }, {}), {
    command: "sakana",
    args: ["--model", "fugu-max", "--yolo", "exec", "--json", "-"],
    stdinText: "fix tests",
  });

  assert.deepEqual(
    buildAgentCommand(
      "sakana",
      { prompt: "", promptFile: "/tmp/task.md", model: "fugu-ultra", reasoningEffort: "xhigh", allow: "read-only" },
      {},
    ),
    {
      command: "sakana",
      args: ["--model", "fugu-ultra", "--effort", "xhigh", "--permission-mode", "read-only", "--deny-network", "exec", "--json", "-"],
      stdinFile: "/tmp/task.md",
    },
  );

  assert.deepEqual(
    buildAgentCommand("sakana", { prompt: "hi" }, { SAKANA_MODEL: "sakana-namazu", SAKANA_CLI_BIN: "/opt/sakana" }),
    {
      command: "/opt/sakana",
      args: ["--model", "sakana-namazu", "--yolo", "exec", "--json", "-"],
      stdinText: "hi",
    },
  );

  assert.deepEqual(
    buildInteractiveAgentCommand("sakana", { prompt: "hi", reasoningEffort: "high", allow: "yolo" }, {}),
    {
      command: "sakana",
      args: ["--model", "fugu-max", "--effort", "high", "--yolo"],
    },
  );

  assert.deepEqual(
    buildInteractiveAgentCommand(
      "sakana",
      { prompt: "continue", sessionMode: "resume", sessionId: "0001795543200-00c0ffee", allow: "read-only" },
      {},
    ),
    {
      command: "sakana",
      args: ["--model", "fugu-max", "--permission-mode", "read-only", "--deny-network", "resume", "0001795543200-00c0ffee"],
    },
  );

  assert.equal(waitTierForAgent("sakana"), "claim");
  assert.deepEqual(getAgentConfig("sakana").seedPaths, [
    ".sakana/config.toml",
    ".sakana/credentials.json",
    ".sakana/providers.json",
  ]);
});

test("rejects one-shot --session and session coordination for sakana while allowing tmux", async () => {
  assert.throws(
    () => buildAgentCommand("sakana", { prompt: "hi", sessionMode: "new", sessionAlias: "work" }, {}),
    /--session is not supported for one-shot sakana runs/,
  );

  const dir = mkdtempSync(join(tmpdir(), "headless-sakana-session-"));
  try {
    const stderr: string[] = [];
    const code = await runCli(["sakana", "--session", "work", "--prompt", "hi", "--print-command"], {
      env: { HOME: join(dir, "home") },
      stderr: (text) => stderr.push(text),
    });
    assert.equal(code, 2);
    assert.match(stderr.join(""), /--session is not supported for one-shot sakana runs/);

    const runStderr: string[] = [];
    const runCode = await runCli(
      ["sakana", "--run", "demo", "--role", "worker", "--coordination", "session", "--prompt", "hi", "--print-command"],
      {
        env: { HOME: join(dir, "home") },
        stderr: (text) => runStderr.push(text),
      },
    );
    assert.equal(runCode, 2);
    assert.match(runStderr.join(""), /sakana run nodes do not support session coordination/);

    const tmuxStdout: string[] = [];
    const tmuxCode = await runCli(
      ["sakana", "--tmux", "--session", "work", "--prompt", "hello sakana", "--print-command"],
      {
        env: { HOME: join(dir, "home") },
        stdout: (text) => tmuxStdout.push(text),
      },
    );
    assert.equal(tmuxCode, 0);
    const lines = tmuxStdout.join("").trim().split("\n");
    assert.match(lines[0] ?? "", /tmux new-session -d -s headless-sakana-work .*sakana --model fugu-max --yolo/);
    assert.match(lines.join("\n"), /tmux set-buffer -b headless-sakana-work-prompt -- 'hello sakana'/);
    assert.match(lines.join("\n"), /tmux paste-buffer -d -b headless-sakana-work-prompt -t headless-sakana-work/);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("parses Sakana config, check auth, and Docker mounts/env", async () => {
  const parsed = parseHeadlessConfig(`
[general]
default_agent = "sakana"

[agents.sakana]
model = "fugu-max"
reasoning_effort = "xhigh"
`);
  assert.equal(parsed.general.defaultAgent, "sakana");
  assert.deepEqual(parsed.agents.sakana, { model: "fugu-max", reasoningEffort: "xhigh" });

  const dir = mkdtempSync(join(tmpdir(), "headless-sakana-check-"));
  try {
    const home = join(dir, "home");
    const sakanaHome = join(dir, "custom-sakana");
    const binDir = join(dir, "bin");
    const workDir = join(dir, "work");
    mkdirSync(join(home, ".sakana"), { recursive: true });
    mkdirSync(sakanaHome, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(home, ".sakana", "config.toml"), "[runtime.client]\nweb_search = true\n");
    writeFileSync(join(home, ".sakana", "credentials.json"), '{"version":1,"credentials":{"sakana":"secret"}}\n');
    writeFileSync(join(home, ".sakana", "providers.json"), '{"providers":[]}\n');
    writeFileSync(join(sakanaHome, "credentials.json"), '{"version":1,"credentials":{"sakana":"secret"}}\n');
    writeExecutable(join(binDir, "sakana"), "#!/bin/sh\necho 'sakana 0.2.1'\n");

    const apiOnly = (await checkAgents({ PATH: binDir, HOME: join(dir, "empty"), SAKANA_API_KEY: "sk-test" }))
      .find((entry) => entry.agent === "sakana");
    assert.equal(apiOnly?.available, true);
    assert.equal(apiOnly?.auth, "api");
    assert.equal(apiOnly?.version, "0.2.1");
    assert.equal(apiOnly?.model, "fugu-max");

    const loginOnly = (await checkAgents({ PATH: binDir, HOME: join(dir, "empty"), SAKANA_HOME: sakanaHome }))
      .find((entry) => entry.agent === "sakana");
    assert.equal(loginOnly?.auth, "oauth");

    const both = (await checkAgents({ PATH: binDir, HOME: home, SAKANA_API_KEY: "sk-test" }))
      .find((entry) => entry.agent === "sakana");
    assert.equal(both?.auth, "api+oauth");

    assert.deepEqual(dockerSessionAgentHomeEnvNames("sakana"), ["SAKANA_HOME"]);
    const dockerCmd = buildDockerAgentCommand({
      agent: "sakana",
      command: buildAgentCommand("sakana", { prompt: "hi" }, {}),
      dockerArgs: [],
      dockerEnv: [],
      env: {
        HOME: home,
        SAKANA_API_KEY: "sk-test",
        SAKANA_BASE_URL: "https://api.sakana.ai/v1",
        SAKANA_MODEL: "fugu-max",
        SAKANA_REASONING_EFFORT: "xhigh",
      },
      image: "ghcr.io/roberttlange/headless:latest",
      workDir,
    });
    assert.ok(dockerCmd.args.includes("SAKANA_API_KEY"));
    assert.ok(dockerCmd.args.includes("SAKANA_BASE_URL"));
    assert.ok(dockerCmd.args.includes("SAKANA_MODEL"));
    assert.ok(dockerCmd.args.includes("SAKANA_REASONING_EFFORT"));
    assert.ok(dockerCmd.args.some((arg) => arg.endsWith(":/tmp/headless-host-home/.sakana/credentials.json:ro")));
    assert.ok(dockerCmd.args.some((arg) => arg.endsWith(":/tmp/headless-host-home/.sakana/config.toml:ro")));
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("extracts Sakana final message, session id, errors, and usage with provider-scoped pricing", () => {
  const trace = [
    JSON.stringify({
      type: "thread.started",
      thread_id: "0001795543200-00c0ffee",
      transcript: "/repo/.sakana/sessions/0001795543200-00c0ffee.jsonl",
      events: "/repo/.sakana/sessions/0001795543200-00c0ffee.events.jsonl",
    }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({ type: "turn.retrying", attempt: 1, max_attempts: 10, message: "transient 503" }),
    JSON.stringify({
      type: "item.completed",
      item: { id: "item_0", type: "command_execution", command: "bash(ls)", aggregated_output: "ok", exit_code: 0, status: "completed" },
    }),
    JSON.stringify({
      type: "item.completed",
      item: {
        id: "item_1",
        type: "agent_message",
        text: 'All tests pass.\n<!--pragma[@std/session-title] {"title":"Test Run"}-->',
      },
    }),
    JSON.stringify({
      type: "turn.completed",
      usage: {
        input_tokens: 2500,
        cached_input_tokens: 1000,
        output_tokens: 250,
        reasoning_output_tokens: 0,
        context_tokens: 1500,
      },
    }),
  ].join("\n");

  assert.equal(extractFinalMessage("sakana", trace), "All tests pass.");
  assert.equal(extractNativeSessionId("sakana", trace), "0001795543200-00c0ffee");
  assert.equal(extractAgentError("sakana", trace), "");

  const failedTrace = JSON.stringify({ type: "turn.failed", error: { message: "no API key configured" } });
  assert.equal(extractAgentError("sakana", failedTrace), "sakana error: turn.failed: no API key configured");

  const fuguMaxUsage = extractUsageSummary("sakana", trace, { provider: "sakana", model: "fugu-max" });
  assert.equal(fuguMaxUsage.provider, "sakana");
  assert.equal(fuguMaxUsage.model, "fugu-max");
  assert.equal(fuguMaxUsage.inputTokens, 1500);
  assert.equal(fuguMaxUsage.cacheReadTokens, 1000);
  assert.equal(fuguMaxUsage.outputTokens, 250);
  assert.equal(fuguMaxUsage.totalTokens, 2750);

  // Do not fall back to unrelated third-party gateway prices for sakana models.
  const pricing = {
    llmgateway: { models: { "fugu-max": { cost: { input: 99, output: 99, cache_read: 9 } } } },
    sakana: { models: { "fugu-ultra": { cost: { input: 5, output: 30, cache_read: 0.5 } } } },
  };
  const unpricedFuguMax = priceUsageSummary(fuguMaxUsage, pricing);
  assert.equal(unpricedFuguMax.pricingStatus, "missing");
  assert.equal(unpricedFuguMax.cost, null);

  const fuguUltraUsage = priceUsageSummary(
    extractUsageSummary("sakana", trace, { provider: "sakana", model: "fugu-ultra" }),
    pricing,
  );
  assert.equal(fuguUltraUsage.pricingStatus, "priced");
  assert.equal(fuguUltraUsage.cost?.input, 0.0075);
  assert.equal(fuguUltraUsage.cost?.cacheRead, 0.0005);
  assert.equal(fuguUltraUsage.cost?.output, 0.0075);
  assert.equal(fuguUltraUsage.cost?.total, 0.0155);
});

test("resolves Sakana workspace transcripts, ignores events sidecars, and derives activity", () => {
  const dir = mkdtempSync(join(tmpdir(), "headless-sakana-transcripts-"));
  try {
    const workDir = realpathSync(dir);
    const sessionsDir = join(workDir, ".sakana", "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const sessionId = "0001795543200-00c0ffee";
    const transcriptPath = join(sessionsDir, `${sessionId}.jsonl`);
    const sidecarPath = join(sessionsDir, `${sessionId}.events.jsonl`);
    writeFileSync(sidecarPath, `${JSON.stringify({ id: "sub_1", msg: { type: "TurnStarted" } })}\n`);

    const nowMs = 1_795_543_200_000;
    const runningLines = [
      JSON.stringify({ type: "message", ts: nowMs, role: "user", content: "check repo" }),
      JSON.stringify({
        type: "message",
        ts: nowMs + 1000,
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } }],
      }),
    ];
    writeFileSync(transcriptPath, `${runningLines.join("\n")}\n`);

    const latest = resolveLatestNativeTranscripts("sakana", workDir, {});
    assert.equal(latest.length, 1);
    assert.equal(latest[0]?.path, transcriptPath);
    assert.equal(latest[0]?.sessionId, sessionId);

    assert.equal(resolveNativeTranscript("sakana", `${sessionId}.events`, workDir, {}), undefined);
    const resolved = resolveNativeTranscript("sakana", sessionId, workDir, {});
    assert.equal(resolved?.path, transcriptPath);

    const runningActivity = deriveNativeTranscriptActivity("sakana", resolved, { nowMs: nowMs + 2000 });
    assert.equal(runningActivity?.status, "running");
    assert.equal(runningActivity?.reason, "pending_tool_use_fresh");

    const finishedLines = [
      ...runningLines,
      JSON.stringify({ type: "message", ts: nowMs + 3000, role: "tool", tool_call_id: "call_1", content: "README.md", exit_code: 0 }),
      JSON.stringify({
        type: "message",
        ts: nowMs + 4000,
        role: "assistant",
        content: 'Found README.md.\n<!--pragma[@std/session-title] {"title":"Repo Check"}-->',
      }),
      JSON.stringify({ type: "token_usage", ts: nowMs + 4001, context_tokens: 1200, total_input_tokens: 1200, total_output_tokens: 40 }),
    ];
    writeFileSync(transcriptPath, `${finishedLines.join("\n")}\n`);

    const updated = resolveNativeTranscript("sakana", sessionId, workDir, {});
    const doneActivity = deriveNativeTranscriptActivity("sakana", updated, { nowMs: nowMs + 5000 });
    assert.equal(doneActivity?.status, "idle");
    assert.equal(doneActivity?.reason, "terminal_done");
    assert.equal(doneActivity?.message, "Found README.md.");
    assert.equal(indexNativeAssistantCompletion("sakana", updated)?.message, "Found README.md.");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("CLI runs fake sakana binary end-to-end for raw output and usage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "headless-sakana-cli-"));
  try {
    const binDir = join(dir, "bin");
    const home = join(dir, "home");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    const fakeSakana = join(binDir, "sakana");
    writeExecutable(
      fakeSakana,
      `#!/usr/bin/env node
const fs = require("node:fs");
const prompt = fs.readFileSync(0, "utf8").trim();
const args = process.argv.slice(2);
console.log(JSON.stringify({ type: "thread.started", thread_id: "0001795543200-abc12345" }));
console.log(JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "echo:" + prompt + "|" + args.join(" ") } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 10, reasoning_output_tokens: 0, context_tokens: 100 } }));
`,
    );

    const stdout: string[] = [];
    const code = await runCli(
      ["sakana", "--prompt", "hello fugu", "--effort", "xhigh", "--usage"],
      {
        env: { HOME: home, PATH: `${binDir}:${process.env.PATH ?? ""}`, HEADLESS_MODELS_DEV_CACHE: "" },
        stdout: (text) => stdout.push(text),
      },
    );
    assert.equal(code, 0);
    const out = stdout.join("");
    assert.match(out, /^echo:hello fugu\|--model fugu-max --effort xhigh --yolo exec --json -/m);
    const usageLine = out.trim().split("\n").at(-1) ?? "";
    const { usage } = JSON.parse(usageLine) as {
      usage: { agent: string; provider: string; model: string; inputTokens: number; cacheReadTokens: number; outputTokens: number };
    };
    assert.equal(usage.agent, "sakana");
    assert.equal(usage.provider, "sakana");
    assert.equal(usage.model, "fugu-max");
    assert.equal(usage.inputTokens, 80);
    assert.equal(usage.cacheReadTokens, 20);
    assert.equal(usage.outputTokens, 10);

    const sdkStdout: string[] = [];
    const sdkCode = await runCli(
      ["sakana", "--prompt", "sdk check", "--sdk-format", "json"],
      {
        env: { HOME: home, PATH: `${binDir}:${process.env.PATH ?? ""}` },
        stdout: (text) => sdkStdout.push(text),
      },
    );
    assert.equal(sdkCode, 0);
    const envelope = JSON.parse(sdkStdout.join("")) as {
      data: { agent: string; finalMessage: string; nativeSessionId: string };
    };
    assert.equal(envelope.data.agent, "sakana");
    assert.equal(envelope.data.nativeSessionId, "0001795543200-abc12345");
    assert.match(envelope.data.finalMessage, /^echo:sdk check\|/);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("hardens Sakana pragma stripping, activity failure states, symlinks, session ids, and mixed-team guards", async () => {
  assert.equal(
    stripSakanaPragmas('note <!-- unclosed\n<!--pragma[@std/session-title] {"title":"x"}-->'),
    "note <!-- unclosed",
  );
  assert.equal(stripSakanaPragmas("keep <!-- normal comment --> text"), "keep <!-- normal comment --> text");
  assert.equal(stripSakanaPragmas('<!--pragma[@std/session-title] {"title":"only"}-->'), "");

  assert.throws(
    () => buildInteractiveAgentCommand("sakana", { prompt: "hi", sessionMode: "resume", sessionId: "--yolo" }, {}),
    /invalid sakana session id/,
  );

  const dir = mkdtempSync(join(tmpdir(), "headless-sakana-hardening-"));
  try {
    const home = join(dir, "home");
    const workParent = join(dir, "work-parent");
    const outside = join(dir, "outside");
    mkdirSync(home, { recursive: true });
    mkdirSync(workParent, { recursive: true });
    mkdirSync(outside, { recursive: true });
    const workDir = realpathSync(workParent);
    writeFileSync(join(outside, "secret.jsonl"), '{"type":"message","role":"assistant","content":"leaked"}\n');

    // Symlinked .sakana/sessions must not escape workDir.
    mkdirSync(join(workDir, ".sakana"), { recursive: true });
    symlinkSync(outside, join(workDir, ".sakana", "sessions"));
    assert.deepEqual(resolveLatestNativeTranscripts("sakana", workDir, {}), []);
    assert.equal(resolveNativeTranscript("sakana", "secret", workDir, {}), undefined);

    // Real sessions dir with a symlinked transcript file and flag-shaped filename.
    rmSync(join(workDir, ".sakana", "sessions"));
    const sessionsDir = join(workDir, ".sakana", "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    symlinkSync(join(outside, "secret.jsonl"), join(sessionsDir, "linked.jsonl"));
    writeFileSync(join(sessionsDir, "--bad.jsonl"), '{"type":"message","role":"assistant","content":"flag"}\n');
    assert.deepEqual(resolveLatestNativeTranscripts("sakana", workDir, {}), []);
    assert.equal(resolveNativeTranscript("sakana", "linked", workDir, {}), undefined);
    assert.equal(resolveNativeTranscript("sakana", "--bad", workDir, {}), undefined);

    // Pragma-only assistant message must not mark terminal_done; turn_failed/turn.failed must.
    const nowMs = 1_795_543_200_000;
    const pragmaPath = join(sessionsDir, "pragmaonly.jsonl");
    writeFileSync(
      pragmaPath,
      [
        JSON.stringify({ type: "message", ts: nowMs, role: "user", content: "hi" }),
        JSON.stringify({ type: "message", ts: nowMs + 1000, role: "assistant", content: '<!--pragma[@std/session-title] {"title":"hi"}-->' }),
      ].join("\n") + "\n",
    );
    const pragmaResolved = resolveNativeTranscript("sakana", "pragmaonly", workDir, {});
    const pragmaActivity = deriveNativeTranscriptActivity("sakana", pragmaResolved, { nowMs: nowMs + 2000 });
    assert.equal(pragmaActivity?.status, "running");
    assert.equal(pragmaActivity?.reason, "recent_activity_fresh");

    const failedPath = join(sessionsDir, "failedrun.jsonl");
    writeFileSync(
      failedPath,
      [
        JSON.stringify({ type: "message", ts: nowMs, role: "user", content: "hi" }),
        JSON.stringify({ type: "turn.failed", ts: nowMs + 1000, error: { message: "rate limited" } }),
      ].join("\n") + "\n",
    );
    const failedActivity = deriveNativeTranscriptActivity("sakana", resolveNativeTranscript("sakana", "failedrun", workDir, {}), {
      nowMs: nowMs + 2000,
    });
    assert.equal(failedActivity?.status, "idle");
    assert.equal(failedActivity?.reason, "terminal_failed");
    assert.equal(failedActivity?.message, "rate limited");

    // Mixed-agent --team sakana/worker with session coordination fails up front.
    const teamStderr: string[] = [];
    const teamCode = await runCli(
      ["codex", "--run", "demo", "--role", "orchestrator", "--team", "sakana/worker=1", "--prompt", "go", "--print-command"],
      { env: { HOME: home }, stderr: (text) => teamStderr.push(text) },
    );
    assert.equal(teamCode, 2);
    assert.match(teamStderr.join(""), /sakana run nodes do not support session coordination/);

    // Show-config, cron add, and unsupported flags (--fast, --profile, --allow none, --output-schema).
    const cfgStdout: string[] = [];
    assert.equal(
      await runCli(["sakana", "--show-config", "--sdk-format", "json"], {
        env: { HOME: home },
        stdout: (text) => cfgStdout.push(text),
      }),
      0,
    );
    const cfg = JSON.parse(cfgStdout.join("")) as { data: { agent: string; model: string; seedPaths: string[] } };
    assert.equal(cfg.data.agent, "sakana");
    assert.equal(cfg.data.model, "fugu-max");
    assert.deepEqual(cfg.data.seedPaths, [".sakana/config.toml", ".sakana/credentials.json", ".sakana/providers.json"]);

    const schemaPath = join(dir, "schema.json");
    writeFileSync(schemaPath, '{"type":"object","properties":{"ok":{"type":"boolean"}}}\n');
    for (const [argv, pattern] of [
      [["sakana", "--fast", "--prompt", "hi", "--print-command"], /--fast is supported only by claude and codex/],
      [["sakana", "--profile", "p", "--prompt", "hi", "--print-command"], /--profile is supported only by codex/],
      [["sakana", "--allow", "none", "--prompt", "hi", "--print-command"], /--allow none is supported only by claude, codex, and antigravity/],
      [["sakana", "--output-schema", schemaPath, "--prompt", "hi", "--print-command"], /--output-schema can only be used with one-shot claude, codex, or antigravity runs/],
    ] as const) {
      const err: string[] = [];
      assert.equal(await runCli([...argv], { env: { HOME: home }, stderr: (text) => err.push(text) }), 2);
      assert.match(err.join(""), pattern);
    }

    const cronDir = join(dir, "cron");
    mkdirSync(cronDir, { recursive: true });
    const cronEnv = { HOME: home, HEADLESS_CRON_DIR: cronDir };
    writeFileSync(cronPidPath(cronEnv), `${process.pid}\n`);
    const cronStdout: string[] = [];
    assert.equal(
      await runCli(["cron", "add", "sakana", "--name", "sakana-job", "--every", "1h", "--prompt", "check", "--work-dir", workDir], {
        env: cronEnv,
        stdinIsTTY: true,
        stdout: (text) => cronStdout.push(text),
      }),
      0,
    );
    assert.equal(readCronJob(cronEnv, "sakana-job")?.agent, "sakana");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
