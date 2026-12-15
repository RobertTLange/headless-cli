import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  agentBinary,
  buildAgentCommand,
  buildInteractiveAgentCommand,
  buildInteractiveOpencodeRun,
} from "../src/agents.ts";
import { prepareBillingAttempt } from "../src/billing.ts";
import { commandForAgent } from "../src/check.ts";
import { runCli } from "../src/cli.ts";

function writeExecutable(path: string, source: string): void {
  writeFileSync(path, source);
  chmodSync(path, 0o755);
}

test("agentBinary resolves per-agent env overrides with CLI_BIN precedence", () => {
  assert.equal(agentBinary("codex", {}), "codex");
  assert.equal(agentBinary("codex", { CODEX_BIN: "/opt/codex" }), "/opt/codex");
  assert.equal(
    agentBinary("codex", { CODEX_CLI_BIN: "/opt/codex-cli", CODEX_BIN: "/opt/codex" }),
    "/opt/codex-cli",
  );

  assert.equal(agentBinary("gemini", {}), "gemini");
  assert.equal(agentBinary("gemini", { GEMINI_BIN: "/opt/gemini" }), "/opt/gemini");
  assert.equal(
    agentBinary("gemini", { GEMINI_CLI_BIN: "/opt/gemini-cli", GEMINI_BIN: "/opt/gemini" }),
    "/opt/gemini-cli",
  );

  assert.equal(agentBinary("opencode", {}), "opencode");
  assert.equal(agentBinary("opencode", { OPENCODE_BIN: "/opt/opencode" }), "/opt/opencode");
  assert.equal(
    agentBinary("opencode", { OPENCODE_CLI_BIN: "/opt/opencode-cli", OPENCODE_BIN: "/opt/opencode" }),
    "/opt/opencode-cli",
  );

  assert.equal(agentBinary("sakana", {}), "sakana");
  assert.equal(agentBinary("sakana", { SAKANA_BIN: "/opt/sakana" }), "/opt/sakana");
  assert.equal(
    agentBinary("sakana", { SAKANA_CLI_BIN: "/opt/sakana-cli", SAKANA_BIN: "/opt/sakana" }),
    "/opt/sakana-cli",
  );
});

test("command builders honor CODEX_BIN, GEMINI_BIN, and OPENCODE_BIN overrides", () => {
  const codexEnv = { CODEX_BIN: "/custom/codex" };
  assert.equal(buildAgentCommand("codex", { prompt: "hi" }, codexEnv).command, "/custom/codex");
  assert.equal(buildInteractiveAgentCommand("codex", { prompt: "hi" }, codexEnv).command, "/custom/codex");

  const geminiEnv = { GEMINI_CLI_BIN: "/custom/gemini" };
  assert.equal(buildAgentCommand("gemini", { prompt: "hi" }, geminiEnv).command, "/custom/gemini");
  assert.equal(buildInteractiveAgentCommand("gemini", { prompt: "hi" }, geminiEnv).command, "/custom/gemini");

  const opencodeEnv = { OPENCODE_BIN: "/custom/opencode" };
  assert.equal(buildAgentCommand("opencode", { prompt: "hi" }, opencodeEnv).command, "/custom/opencode");
  assert.equal(buildInteractiveAgentCommand("opencode", { prompt: "hi" }, opencodeEnv).command, "/custom/opencode");
  assert.equal(buildInteractiveOpencodeRun({ prompt: "hi" }, opencodeEnv).command, "/custom/opencode");

  const sakanaEnv = { SAKANA_BIN: "/custom/sakana" };
  assert.equal(buildAgentCommand("sakana", { prompt: "hi" }, sakanaEnv).command, "/custom/sakana");
  assert.equal(buildInteractiveAgentCommand("sakana", { prompt: "hi" }, sakanaEnv).command, "/custom/sakana");

  assert.equal(commandForAgent("codex", codexEnv), "/custom/codex");
  assert.equal(commandForAgent("gemini", geminiEnv), "/custom/gemini");
  assert.equal(commandForAgent("opencode", opencodeEnv), "/custom/opencode");
  assert.equal(commandForAgent("sakana", sakanaEnv), "/custom/sakana");
});

test("CLI --check detects CODEX_BIN, GEMINI_BIN, and OPENCODE_BIN overrides", async () => {
  const dir = mkdtempSync(join(tmpdir(), "headless-agent-bin-"));
  try {
    const binDir = join(dir, "bin");
    mkdirSync(binDir);
    const fakeCodex = join(binDir, "custom-codex");
    const fakeGemini = join(binDir, "custom-gemini");
    const fakeOpencode = join(binDir, "custom-opencode");
    writeExecutable(fakeCodex, "#!/bin/sh\necho 'codex-cli 2.1.0'\n");
    writeExecutable(fakeGemini, "#!/bin/sh\necho '0.42.0'\n");
    writeExecutable(fakeOpencode, "#!/bin/sh\necho '1.9.0'\n");

    const stdout: string[] = [];
    const code = await runCli(["--check"], {
      env: {
        PATH: binDir,
        CODEX_BIN: fakeCodex,
        GEMINI_CLI_BIN: fakeGemini,
        OPENCODE_BIN: fakeOpencode,
      },
      stdout: (text) => stdout.push(text),
    });

    const output = stdout.join("");
    assert.equal(code, 0);
    assert.match(output, /^\| codex\s+\| ✓\s+\| -\s+\| 2\.1\.0\s+\|/m);
    assert.match(output, /^\| gemini\s+\| ✓\s+\| -\s+\| 0\.42\.0\s+\|/m);
    assert.match(output, /^\| opencode\s+\| ✓\s+\| -\s+\| 1\.9\.0\s+\|/m);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("billing auth check honors CODEX_BIN override", () => {
  const dir = mkdtempSync(join(tmpdir(), "headless-codex-billing-bin-"));
  try {
    const home = join(dir, "home");
    const codexHome = join(home, ".codex");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, "config.toml"), 'cli_auth_credentials_store = "keyring"\n');
    const fakeCodex = join(dir, "my-codex");
    writeExecutable(
      fakeCodex,
      "#!/bin/sh\nif [ \"$1\" = \"login\" ] && [ \"$2\" = \"status\" ]; then echo 'Logged in using ChatGPT'; exit 0; fi\nexit 1\n",
    );

    const attempt = prepareBillingAttempt(
      "codex",
      { prompt: "hi" },
      { HOME: home, PATH: process.env.PATH, CODEX_BIN: fakeCodex },
      "subscription",
    );
    assert.equal(attempt.route, "subscription");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
