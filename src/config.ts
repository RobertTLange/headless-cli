import { readFileSync } from "node:fs";
import { join } from "node:path";

import { isCoordinationMode, isRole, type CoordinationMode, type Role } from "./roles.js";
import { isReasoningEffort, type AgentName, type AllowMode, type BillingMode, type Env, type ReasoningEffort } from "./types.js";

export interface AgentDefaults {
  billing?: BillingMode;
  model?: string;
  reasoningEffort?: ReasoningEffort;
}

export interface RoleDefaults {
  model?: string;
  reasoningEffort?: ReasoningEffort;
  allow?: AllowMode;
  baseInstructionPrompt?: string;
}

export interface InvocationDefaults extends AgentDefaults {
  allow?: AllowMode;
  baseInstructionPrompt?: string;
}

export interface GeneralDefaults {
  timeoutSeconds?: number;
  defaultAgent?: AgentName;
  coordination?: CoordinationMode;
  runStatusIntervalMs?: number;
  listWaitingAfterMs?: number;
}

export interface HeadlessConfig {
  general: GeneralDefaults;
  agents: Partial<Record<AgentName, AgentDefaults>>;
  roles: Partial<Record<Role, RoleDefaults>>;
}

export const BUILTIN_AGENT_DEFAULTS: Record<AgentName, AgentDefaults> = {
  acp: {},
  antigravity: {},
  claude: { model: "claude-opus-4-6" },
  codex: { model: "gpt-5.5" },
  cursor: { model: "gpt-5.5", reasoningEffort: "medium" },
  gemini: { model: "gemini-3.1-pro-preview" },
  opencode: { model: "openai/gpt-5.4" },
  pi: { model: "openai-codex/gpt-5.5" },
  sakana: { model: "fugu-max" },
};

export function headlessConfigPath(env: Env): string | undefined {
  return env.HOME ? join(env.HOME, ".headless", "config.toml") : undefined;
}

export function loadHeadlessConfig(env: Env): HeadlessConfig {
  const path = headlessConfigPath(env);
  if (!path) return emptyHeadlessConfig();

  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return emptyHeadlessConfig();
  }
  return parseHeadlessConfig(content);
}

export function resolveAgentDefaults(
  agent: AgentName,
  options: AgentDefaults,
  env: Env,
  config: HeadlessConfig,
): AgentDefaults {
  const configured = config.agents[agent] ?? {};
  return {
    model: options.model ?? envModelDefault(agent, env) ?? configured.model,
    reasoningEffort: options.reasoningEffort ?? configured.reasoningEffort,
  };
}

export function resolveInvocationDefaults(
  agent: AgentName,
  role: Role | undefined,
  options: InvocationDefaults,
  env: Env,
  config: HeadlessConfig,
): InvocationDefaults {
  const configuredAgent = config.agents[agent] ?? {};
  const configuredRole = role ? (config.roles[role] ?? {}) : {};
  return {
    model: options.model ?? envModelDefault(agent, env) ?? configuredRole.model ?? configuredAgent.model,
    reasoningEffort: options.reasoningEffort ?? configuredRole.reasoningEffort ?? configuredAgent.reasoningEffort,
    allow: options.allow ?? configuredRole.allow,
    baseInstructionPrompt: configuredRole.baseInstructionPrompt,
  };
}

function envModelDefault(agent: AgentName, env: Env): string | undefined {
  if (agent === "codex") return env.CODEX_MODEL;
  if (agent === "pi") return env.PI_CODING_AGENT_MODEL;
  if (agent === "sakana") return env.SAKANA_MODEL;
  return undefined;
}

function emptyHeadlessConfig(): HeadlessConfig {
  return { general: {}, agents: {}, roles: {} };
}

type ConfigSection = { kind: "general" } | { kind: "agent"; name: AgentName } | { kind: "role"; name: Role };

export function parseHeadlessConfig(content: string): HeadlessConfig {
  const config = emptyHeadlessConfig();
  let currentSection: ConfigSection | undefined;
  const lines = content.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? "";
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;

    if (line === "[general]") {
      currentSection = { kind: "general" };
      continue;
    }

    const section = line.match(/^\[(agents|roles)\.([A-Za-z0-9_-]+)\]$/);
    if (section) {
      if (section[1] === "agents") {
        const name = parseAgentName(section[2] ?? "", index + 1);
        currentSection = { kind: "agent", name };
        config.agents[name] = config.agents[name] ?? {};
      } else {
        const name = parseRoleName(section[2] ?? "", index + 1);
        currentSection = { kind: "role", name };
        config.roles[name] = config.roles[name] ?? {};
      }
      continue;
    }
    if (/^\[/.test(line)) {
      throw new Error(`unsupported headless config section at line ${index + 1}: ${rawLine}`);
    }

    const assignment = line.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(.+)$/);
    if (!assignment) {
      throw new Error(`invalid headless config at line ${index + 1}: ${rawLine}`);
    }
    if (!currentSection) {
      throw new Error(
        `headless config key must be inside [general], [agents.<name>], or [roles.<name>] at line ${index + 1}`,
      );
    }

    const key = assignment[1] ?? "";
    const rawValue = assignment[2] ?? "";
    if (currentSection.kind === "general") {
      parseGeneralConfigValue(config.general, key, rawValue, index + 1);
      continue;
    }

    const parsedValue = parseTomlString(rawValue, index + 1, lines, index);
    index = parsedValue.nextIndex;
    if (currentSection.kind === "agent") {
      const defaults = config.agents[currentSection.name] ?? {};
      if (key === "model") {
        defaults.model = parsedValue.value;
      } else if (key === "reasoning_effort") {
        defaults.reasoningEffort = parseConfigReasoningEffort(parsedValue.value, index + 1);
      } else if (key === "billing") {
        defaults.billing = parseConfigBilling(parsedValue.value, index + 1);
      } else {
        throw new Error(`unsupported headless agent config key at line ${index + 1}: ${key}`);
      }
      config.agents[currentSection.name] = defaults;
      continue;
    }

    const defaults = config.roles[currentSection.name] ?? {};
    if (key === "model") {
      defaults.model = parsedValue.value;
    } else if (key === "reasoning_effort") {
      defaults.reasoningEffort = parseConfigReasoningEffort(parsedValue.value, index + 1);
    } else if (key === "allow") {
      defaults.allow = parseConfigAllow(parsedValue.value, index + 1);
    } else if (key === "base_instruction_prompt") {
      defaults.baseInstructionPrompt = parsedValue.value;
    } else {
      throw new Error(`unsupported headless role config key at line ${index + 1}: ${key}`);
    }
    config.roles[currentSection.name] = defaults;
  }

  return config;
}

function parseGeneralConfigValue(defaults: GeneralDefaults, key: string, rawValue: string, lineNumber: number): void {
  if (key === "timeout_seconds") {
    defaults.timeoutSeconds = parseConfigPositiveInteger(rawValue, lineNumber, key);
  } else if (key === "default_agent") {
    defaults.defaultAgent = parseConfigDefaultAgent(parseSimpleTomlString(rawValue, lineNumber), lineNumber);
  } else if (key === "coordination") {
    defaults.coordination = parseConfigCoordination(parseSimpleTomlString(rawValue, lineNumber), lineNumber);
  } else if (key === "run_status_interval_ms") {
    defaults.runStatusIntervalMs = parseConfigPositiveInteger(rawValue, lineNumber, key);
  } else if (key === "list_waiting_after_ms") {
    defaults.listWaitingAfterMs = parseConfigPositiveInteger(rawValue, lineNumber, key);
  } else {
    throw new Error(`unsupported headless general config key at line ${lineNumber}: ${key}`);
  }
}

function parseAgentName(value: string, lineNumber: number): AgentName {
  if (
    value === "acp" ||
    value === "antigravity" ||
    value === "claude" ||
    value === "codex" ||
    value === "cursor" ||
    value === "gemini" ||
    value === "opencode" ||
    value === "pi" ||
    value === "sakana"
  ) {
    return value;
  }
  throw new Error(`unsupported headless config agent at line ${lineNumber}: ${value}`);
}

function parseRoleName(value: string, lineNumber: number): Role {
  if (isRole(value)) {
    return value;
  }
  throw new Error(`unsupported headless config role at line ${lineNumber}: ${value}`);
}

function parseConfigReasoningEffort(value: string, lineNumber: number): ReasoningEffort {
  if (isReasoningEffort(value)) {
    return value;
  }
  throw new Error(`unsupported headless config reasoning_effort at line ${lineNumber}: ${value}`);
}

function parseConfigBilling(value: string, lineNumber: number): BillingMode {
  if (value === "auto" || value === "subscription" || value === "api") return value;
  throw new Error(`headless config billing must be auto, subscription, or api at line ${lineNumber}`);
}

function parseConfigAllow(value: string, lineNumber: number): AllowMode {
  if (value === "read-only" || value === "yolo") {
    return value;
  }
  if (value === "none") {
    throw new Error(`headless config allow at line ${lineNumber} cannot be none: roles need tools; pass --allow none per run`);
  }
  if (value === "mcp") {
    throw new Error(`headless config allow at line ${lineNumber} cannot be mcp: pass --allow mcp --mcp-config per run`);
  }
  throw new Error(`unsupported headless config allow at line ${lineNumber}: ${value}`);
}

function parseConfigDefaultAgent(value: string, lineNumber: number): AgentName {
  if (
    value === "claude" ||
    value === "antigravity" ||
    value === "codex" ||
    value === "cursor" ||
    value === "gemini" ||
    value === "opencode" ||
    value === "pi" ||
    value === "sakana"
  ) {
    return value;
  }
  throw new Error(`unsupported headless default_agent at line ${lineNumber}: ${value}`);
}

function parseConfigCoordination(value: string, lineNumber: number): CoordinationMode {
  if (isCoordinationMode(value)) {
    return value;
  }
  throw new Error(`unsupported headless config coordination at line ${lineNumber}: ${value}`);
}

function parseConfigPositiveInteger(value: string, lineNumber: number, key: string): number {
  const trimmed = value.trim();
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || String(parsed) !== trimmed) {
    throw new Error(`headless config ${key} must be a positive integer at line ${lineNumber}`);
  }
  return parsed;
}

function parseSimpleTomlString(value: string, lineNumber: number): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return JSON.parse(trimmed) as string;
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  throw new Error(`headless config value must be a quoted string at line ${lineNumber}`);
}

function parseTomlString(
  value: string,
  lineNumber: number,
  lines: string[],
  index: number,
): { value: string; nextIndex: number } {
  const trimmed = value.trim();
  if (trimmed.startsWith('"""') || trimmed.startsWith("'''")) {
    return parseMultilineTomlString(trimmed, lineNumber, lines, index);
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return { value: JSON.parse(trimmed) as string, nextIndex: index };
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return { value: trimmed.slice(1, -1), nextIndex: index };
  }
  throw new Error(`headless config value must be a quoted string at line ${lineNumber}`);
}

function parseMultilineTomlString(
  firstValue: string,
  lineNumber: number,
  lines: string[],
  startIndex: number,
): { value: string; nextIndex: number } {
  const delimiter = firstValue.startsWith('"""') ? '"""' : "'''";
  const pieces: string[] = [];
  let rest = firstValue.slice(3);
  let nextIndex = startIndex;

  while (true) {
    const end = rest.indexOf(delimiter);
    if (end >= 0) {
      pieces.push(rest.slice(0, end));
      return { value: normalizeMultilineString(pieces.join("\n")), nextIndex };
    }
    pieces.push(rest);
    nextIndex += 1;
    if (nextIndex >= lines.length) {
      throw new Error(`unterminated multiline string at line ${lineNumber}`);
    }
    rest = lines[nextIndex] ?? "";
  }
}

function normalizeMultilineString(value: string): string {
  return value.replace(/^\n/, "").replace(/\n$/, "");
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === "\\" && quote === '"') {
      index += 1;
      continue;
    }
    if ((char === '"' || char === "'") && quote === undefined) {
      quote = char;
      continue;
    }
    if (char === quote) {
      quote = undefined;
      continue;
    }
    if (char === "#" && quote === undefined) {
      return line.slice(0, index);
    }
  }
  return line;
}
