import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildAgentCommand } from "../src/agents.ts";
import { runCli } from "../src/cli.ts";
import { quoteCommand } from "../src/shell.ts";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

// Plain JSON-RPC over stdio, so the tests see exactly what an ACP agent receives.
const mockServer = `
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [scenarioPath, logPath, ...serverArgs] = process.argv.slice(2);
const { configOptions, onSet } = JSON.parse(readFileSync(scenarioPath, "utf8"));
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  appendFileSync(logPath, JSON.stringify({ method, params, serverArgs }) + "\\n");
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (method === "session/new") send({ id, result: { sessionId: "s1", ...(configOptions ? { configOptions } : {}) } });
  if (method === "session/set_config_option") {
    if (onSet === "reject") return send({ id, error: { code: -32602, message: "model is disabled by policy" } });
    if (onSet === "empty") return send({ id, result: {} });
    if (onSet !== "ignore") configOptions.find((option) => option.id === params.configId).currentValue = params.value;
    send({ id, result: { configOptions } });
  }
  if (method === "session/prompt") {
    const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } };
    send({ method: "session/update", params: { sessionId: "s1", update } });
    send({ id, result: { stopReason: "end_turn" } });
  }
});
`;

const modeOption = {
  type: "select",
  id: "mode",
  name: "Mode",
  category: "mode",
  currentValue: "agent",
  options: [{ value: "agent", name: "Agent" }],
};

function modelOption(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "select",
    id: "model",
    name: "Model",
    category: "model",
    currentValue: "default-model",
    options: [
      { value: "default-model", name: "Default" },
      { value: "other-model", name: "Other" },
    ],
    ...overrides,
  };
}

interface Scenario {
  configOptions?: Record<string, unknown>[];
  onSet?: "reject" | "ignore" | "empty";
}

// The server command may carry flags that look like the adapter's own.
const serverArgs = ["--model", "server-default", "--", "tail"];

async function runAcp(scenario: Scenario, args: string[], config?: string) {
  const dir = mkdtempSync(join(tmpdir(), "headless-acp-model-"));
  try {
    const serverPath = join(dir, "server.mjs");
    const scenarioPath = join(dir, "scenario.json");
    const logPath = join(dir, "requests.jsonl");
    writeFileSync(serverPath, mockServer);
    writeFileSync(scenarioPath, JSON.stringify(scenario));
    if (config) {
      mkdirSync(join(dir, ".headless"));
      writeFileSync(join(dir, ".headless", "config.toml"), config);
    }
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(["acp", "--prompt", "hello", ...args], {
      env: {
        ...process.env,
        HOME: dir,
        HEADLESS_BIN: quoteCommand({ command: process.execPath, args: ["--import", "tsx", join(repoRoot, "src", "cli.ts")] }),
        HEADLESS_ACP_COMMAND: quoteCommand({ command: process.execPath, args: [serverPath, scenarioPath, logPath, ...serverArgs] }),
      },
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
    });
    const requests = existsSync(logPath)
      ? readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      : [];
    return {
      code,
      stdout: stdout.join(""),
      stderr: stderr.join(""),
      methods: requests.map((request) => request.method),
      serverArgs: requests[0]?.serverArgs,
      configRequest: requests.find((request) => request.method === "session/set_config_option")?.params,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const setup = ["initialize", "session/new"];

test("ACP adapter command carries the requested model", () => {
  const env = { HEADLESS_BIN: "headless-dev", HEADLESS_ACP_COMMAND: "copilot --acp --stdio" };
  assert.deepEqual(buildAgentCommand("acp", { prompt: "hello", model: "other-model" }, env), {
    command: "headless-dev",
    args: ["acp-client", "--model", "other-model", "--", "copilot", "--acp", "--stdio"],
    stdinText: "hello",
  });
});

test("ACP model is set through the session config option before the prompt", async () => {
  const result = await runAcp({ configOptions: [modeOption, modelOption()] }, ["--model", "other-model"]);

  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "done\n");
  assert.deepEqual(result.methods, [...setup, "session/set_config_option", "session/prompt"]);
  assert.deepEqual(result.configRequest, { sessionId: "s1", configId: "model", value: "other-model" });
  assert.deepEqual(result.serverArgs, serverArgs);
});

test("ACP model from the config file is applied to a selector without a category", async () => {
  const selector = modelOption({ category: undefined });
  const result = await runAcp({ configOptions: [selector] }, [], '[agents.acp]\nmodel = "other-model"\n');

  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.configRequest, { sessionId: "s1", configId: "model", value: "other-model" });
});

test("ACP model selector is found by category and may group its options", async () => {
  const grouped = modelOption({
    id: "llm",
    options: [
      { group: "a", name: "A", options: [{ value: "default-model", name: "Default" }] },
      { group: "b", name: "B", options: [{ value: "other-model", name: "Other" }] },
    ],
  });
  const result = await runAcp({ configOptions: [grouped] }, ["--model", "other-model"]);

  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.configRequest, { sessionId: "s1", configId: "llm", value: "other-model" });
});

test("ACP runs without --model leave the agent's model alone", async () => {
  const result = await runAcp({ configOptions: [modelOption()] }, []);

  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.methods, [...setup, "session/prompt"]);
});

test("ACP skips session/set_config_option when the requested model is already active", async () => {
  const result = await runAcp({ configOptions: [modelOption()] }, ["--model", "default-model"]);

  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.methods, [...setup, "session/prompt"]);
});

test("ACP adapter parses --model values that match the -- separator", async () => {
  const selector = modelOption({
    options: [
      { value: "default-model", name: "Default" },
      { value: "--", name: "Dashes" },
    ],
  });
  const result = await runAcp({ configOptions: [selector] }, ["--model", "--"]);

  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.configRequest, { sessionId: "s1", configId: "model", value: "--" });
  assert.deepEqual(result.serverArgs, serverArgs);
});

test("ACP adapter rejects malformed adapter flags", async () => {
  const missingStderr: string[] = [];
  const missingCode = await runCli(["acp-client", "--model"], {
    stderr: (text) => missingStderr.push(text),
  });
  assert.equal(missingCode, 2);
  assert.match(missingStderr.join(""), /ACP adapter --model requires a value/);

  const unknownStderr: string[] = [];
  const unknownCode = await runCli(["acp-client", "--bogus", "--", "echo"], {
    stderr: (text) => unknownStderr.push(text),
  });
  assert.equal(unknownCode, 2);
  assert.match(unknownStderr.join(""), /ACP adapter unknown option: --bogus/);
});

test("ACP tmux warns when --model is ignored", async () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(
    ["acp", "--tmux", "--acp-command", "example-acp", "--model", "other-model", "--prompt", "hello", "--print-command"],
    {
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
    },
  );

  assert.equal(code, 0);
  assert.match(stderr.join(""), /--model is not supported by acp in tmux mode and was ignored/);
});

const failures: { name: string; scenario: Scenario; error: RegExp; sent: string[] }[] = [
  {
    name: "ACP run stops before the prompt when the model is not offered",
    scenario: { configOptions: [modelOption({ options: [{ value: "default-model", name: "Default" }] })] },
    error: /does not offer model other-model; available: default-model/,
    sent: [],
  },
  {
    name: "ACP run stops before the prompt when the model selector offers no models",
    scenario: { configOptions: [modelOption({ options: [] })] },
    error: /does not offer model other-model; no models are available/,
    sent: [],
  },
  {
    name: "ACP run stops before the prompt when the agent has no model selector",
    scenario: { configOptions: [modeOption] },
    error: /does not offer model selection/,
    sent: [],
  },
  {
    name: "ACP run stops before the prompt when the agent rejects the model",
    scenario: { configOptions: [modelOption()], onSet: "reject" },
    error: /model is disabled by policy/,
    sent: ["session/set_config_option"],
  },
  {
    name: "ACP run stops before the prompt when the agent keeps another model",
    scenario: { configOptions: [modelOption()], onSet: "ignore" },
    error: /kept model default-model instead of other-model/,
    sent: ["session/set_config_option"],
  },
  {
    name: "ACP run stops cleanly when session/set_config_option omits configOptions",
    scenario: { configOptions: [modelOption()], onSet: "empty" },
    error: /kept model unknown instead of other-model/,
    sent: ["session/set_config_option"],
  },
];

for (const { name, scenario, error, sent } of failures) {
  test(name, async () => {
    const result = await runAcp(scenario, ["--model", "other-model"]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, error);
    assert.deepEqual(result.methods, [...setup, ...sent]);
  });
}
