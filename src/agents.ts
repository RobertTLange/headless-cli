import type {
  AgentConfig,
  AgentHarness,
  AgentName,
  AllowMode,
  BuildOptions,
  BuiltCommand,
  Env,
  ReasoningEffort,
  WaitTier,
} from "./types.js";
import { execFileSync } from "node:child_process";
import { accessSync, closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { delimiter, join } from "node:path";
import { commandFromCustom, resolveAcpCommand } from "./acp.js";
import { BUILTIN_AGENT_DEFAULTS } from "./config.js";
import { validateCodexProfileName } from "./codex-profile.js";
import { claudeMcpAllowedTools, claudeMcpDeniedTools, readMcpConfig, type McpConfig } from "./mcp.js";
import {
  detectOpencodeVersionInfo,
  formatOpencodeModel,
  type OpencodeMajorVersion,
  type OpencodeVersionInfo,
} from "./opencode-version.js";

const agentOrder: AgentName[] = ["acp", "antigravity", "claude", "codex", "cursor", "gemini", "opencode", "pi", "sakana"];
const defaultClaudeModel = BUILTIN_AGENT_DEFAULTS.claude.model;
const defaultCodexModel = BUILTIN_AGENT_DEFAULTS.codex.model;
export const DEFAULT_CURSOR_MODEL = BUILTIN_AGENT_DEFAULTS.cursor.model ?? "gpt-5.5";
export const DEFAULT_GEMINI_MODEL = BUILTIN_AGENT_DEFAULTS.gemini.model ?? "gemini-3.1-pro-preview";
export const DEFAULT_OPENCODE_MODEL = BUILTIN_AGENT_DEFAULTS.opencode.model ?? "openai/gpt-5.4";
export const DEFAULT_PI_MODEL = BUILTIN_AGENT_DEFAULTS.pi.model ?? "openai-codex/gpt-5.5";
export const DEFAULT_SAKANA_MODEL = BUILTIN_AGENT_DEFAULTS.sakana.model ?? "fugu-max";
const claudeReadOnlyTools = "Read,Grep,Glob,LS,WebFetch,WebSearch";
// `--allow none`: the agent only answers the prompt. Besides switching the built-in tools off, each harness also
// skips whatever could add tools back (user/project settings, MCP servers, hooks, skills, plugins).
// Claude is left with no tools. Codex has no switch for two built-ins: apply_patch (refused by the read-only
// sandbox) and its script sandbox (no filesystem, process or network access).
const toolFreeAgents: AgentName[] = ["claude", "codex", "antigravity"];
const mcpOnlyAgents: AgentName[] = ["claude", "codex", "antigravity"];
const outputSchemaAgents: AgentName[] = ["claude", "codex", "antigravity"];
const addDirAgents: AgentName[] = ["antigravity", "claude", "codex", "gemini"];
const isolatedAgents: AgentName[] = ["antigravity", "claude", "codex"];
const claudeNoToolsArgs = [
  "--tools",
  "",
  "--strict-mcp-config",
  "--disable-slash-commands",
  "--setting-sources",
  "",
  "--no-chrome",
  "--no-session-persistence",
];
const codexIsolatedDisabledFeatures = [
  "hooks",
  "plugins",
  "apps",
  "memories",
  "skill_search",
  "skill_mcp_dependency_install",
  "remote_plugin",
];
const codexMcpDisabledFeatures = [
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
  "multi_agent_v2",
  "goals",
  "view_image",
  "sleep_tool",
  "skill_search",
  "skill_mcp_dependency_install",
  "remote_plugin",
];
// Claude expands `@path` in the prompt into the file's contents whatever the tool list says,
// and loads auto-memory independently of `--setting-sources ""`.
const claudeNoToolsEnv: Env = {
  CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
};
const minClaudeToolFreeVersion = [2, 1, 299] as const;
export const MIN_CLAUDE_TOOL_FREE_VERSION = minClaudeToolFreeVersion.join(".");
const codexNoToolsFeatures = [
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
];
const codexNoToolsArgs = [
  "--ephemeral",
  "--ignore-user-config",
  "--ignore-rules",
  "-c",
  'web_search="disabled"',
  "-c",
  "project_doc_max_bytes=0",
  ...codexNoToolsFeatures.flatMap((feature) => ["--disable", feature]),
];
const opencodeReadOnlyConfig = JSON.stringify({
  permission: {
    read: "allow",
    edit: "deny",
    bash: "deny",
    webfetch: "allow",
    websearch: "allow",
    codesearch: "allow",
    task: "deny",
  },
});
const opencodeV2ReadOnlyPermissions = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "read", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "deny" },
  { action: "read", resource: "*.env.*", effect: "deny" },
  { action: "read", resource: "*.env.example", effect: "allow" },
  { action: "grep", resource: "*", effect: "allow" },
  { action: "glob", resource: "*", effect: "allow" },
  { action: "webfetch", resource: "*", effect: "allow" },
  { action: "websearch", resource: "*", effect: "allow" },
  { action: "codesearch", resource: "*", effect: "allow" },
];
// Mirror read-only permissions with `tool.use` policies so per-agent permissions, subagents, saved approvals,
// and extra tools cannot bypass read-only. Note: OpenCode v2 evaluates `policies` in reverse config-load order,
// so OPENCODE_CONFIG_CONTENT policies sit at the lowest policy precedence (below user, project, OPENCODE_CONFIG,
// well-known, and Console `policies`); use OS containment or host-level policy config for adversarial repositories.
const opencodeV2ReadOnlyPolicies = [
  { action: "tool.use", resource: "*", effect: "deny" },
  { action: "tool.use", resource: "read:*", effect: "allow" },
  { action: "tool.use", resource: "read:*.env", effect: "deny" },
  { action: "tool.use", resource: "read:*.env.*", effect: "deny" },
  { action: "tool.use", resource: "read:*.env.example", effect: "allow" },
  { action: "tool.use", resource: "grep:*", effect: "allow" },
  { action: "tool.use", resource: "glob:*", effect: "allow" },
  { action: "tool.use", resource: "webfetch:*", effect: "allow" },
  { action: "tool.use", resource: "websearch:*", effect: "allow" },
  { action: "tool.use", resource: "codesearch:*", effect: "allow" },
];
const opencodeV2ReadOnlyConfig = JSON.stringify({
  permissions: opencodeV2ReadOnlyPermissions,
  policies: opencodeV2ReadOnlyPolicies,
});

function withModel(args: string[], model: string | undefined): string[] {
  return model ? [...args, "--model", model] : args;
}

export function claudeModel(model: string | undefined): string | undefined {
  if (model === undefined) return undefined;

  const trimmed = model.trim();
  const match = trimmed.match(/^(?:claude-)?(opus|sonnet|haiku|fable)-(\d+)(?:[.-](\d+))?(-\d{8})?$/i);
  if (!match) return trimmed;

  const family = match[1]?.toLowerCase();
  const major = match[2];
  const minor = match[3] ? `-${match[3]}` : "";
  const suffix = match[4] ?? "";
  return `claude-${family}-${major}${minor}${suffix}`;
}

function withClaudeModel(args: string[], model: string | undefined): string[] {
  return withModel(args, claudeModel(model));
}

function withClaudeEffort(args: string[], effort: ReasoningEffort | undefined): string[] {
  return effort ? [...args, "--effort", effort] : args;
}

function withClaudeSettings(
  args: string[],
  options: { fast?: boolean; allow?: AllowMode; isolated?: boolean },
): string[] {
  const settings: Record<string, boolean> = {};
  if (options.fast !== undefined) settings.fastMode = options.fast;
  if (options.allow === "none" || options.allow === "mcp" || options.isolated) {
    settings.autoMemoryEnabled = false;
  }
  if (Object.keys(settings).length === 0) return args;
  return [...args, "--settings", JSON.stringify(settings)];
}

function withCodexServiceTier(args: string[], fast: boolean | undefined): string[] {
  if (fast === undefined) return args;
  return [...args, "-c", `service_tier="${fast ? "fast" : "default"}"`];
}

function withClaudeAllow(
  args: string[],
  allow: AllowMode | undefined,
  options?: Pick<BuildOptions, "mcpConfigFile" | "mcpConfig" | "mcpRuntime">,
): string[] {
  if (allow === "none") {
    return [...args, ...claudeNoToolsArgs];
  }
  if (allow === "mcp") {
    const config = options?.mcpConfig ?? (options?.mcpConfigFile ? readMcpConfig(options.mcpConfigFile) : undefined);
    const mcpPath = options?.mcpRuntime?.claudeMcpConfigFile ?? options?.mcpConfigFile;
    const allowed = config ? claudeMcpAllowedTools(config) : [];
    const denied = config ? claudeMcpDeniedTools(config) : [];
    return [
      ...args,
      "--tools",
      "",
      "--strict-mcp-config",
      ...(mcpPath ? ["--mcp-config", mcpPath] : []),
      ...(allowed.length > 0 ? ["--allowedTools", allowed.join(",")] : []),
      ...(denied.length > 0 ? ["--disallowedTools", denied.join(",")] : []),
      "--permission-prompts",
      "none",
      "--disable-slash-commands",
      "--setting-sources",
      "",
      "--no-chrome",
      "--no-session-persistence",
    ];
  }
  if (allow === "read-only") {
    return [...args, "--tools", claudeReadOnlyTools, "--allowedTools", claudeReadOnlyTools, "--permission-mode", "dontAsk"];
  }
  return allow === "yolo" || allow === undefined ? [...args, "--dangerously-skip-permissions"] : args;
}

function withCursorAllow(args: string[], allow: AllowMode | undefined): string[] {
  if (allow === "read-only") {
    return args;
  }
  return allow === "yolo" || allow === undefined ? [...args, "--force"] : args;
}

function isCursorReasoningVariant(model: string): boolean {
  return supportsCursorReasoningVariants(model) && /-(low|medium|high|xhigh|extra-high)(-fast)?$/i.test(model);
}

function isCursorParameterizedModel(model: string): boolean {
  const openBracket = model.lastIndexOf("[");
  return openBracket > 0 && model.endsWith("]");
}

function withCursorReasoningEffort(model: string, effort: ReasoningEffort): string {
  const openBracket = model.lastIndexOf("[");
  if (openBracket <= 0 || !model.endsWith("]")) {
    return `${model}[effort=${effort}]`;
  }

  const baseModel = model.slice(0, openBracket);
  const parameters = model
    .slice(openBracket + 1, -1)
    .split(",")
    .map((parameter) => parameter.trim())
    .filter(Boolean);
  if (parameters.some((parameter) => /^effort\s*=/i.test(parameter))) {
    return model;
  }
  parameters.push(`effort=${effort}`);
  return `${baseModel}[${parameters.join(",")}]`;
}

const parameterizedCursorEfforts = new Set<ReasoningEffort>(["none", "minimal", "max", "ultra"]);

function supportsCursorReasoningVariants(model: string): boolean {
  return /^gpt-\d/i.test(model);
}

function cursorReasoningVariant(model: string, effort: ReasoningEffort): string | undefined {
  const variants: Partial<Record<ReasoningEffort, string>> =
    model === "gpt-5.5"
      ? { medium: "gpt-5.5-medium", high: "gpt-5.5-high", xhigh: "gpt-5.5-extra-high" }
      : model === "gpt-5.4" ||
          model === "gpt-5.4-mini" ||
          model === "gpt-5.4-nano" ||
          model === "gpt-5.2" ||
          model.endsWith("-codex") ||
          model.endsWith("-codex-spark-preview")
        ? {
            low: `${model}-low`,
            high: `${model}-high`,
            xhigh: `${model}-xhigh`,
            ...(model === "gpt-5.4" || model === "gpt-5.4-mini" || model === "gpt-5.4-nano"
              ? { medium: `${model}-medium` }
              : {}),
          }
        : model === "gpt-5.1"
          ? { low: "gpt-5.1-low", high: "gpt-5.1-high" }
          : {};

  return variants[effort];
}

export function cursorModel(options: Pick<BuildOptions, "model" | "reasoningEffort">): string {
  const model = options.model ?? DEFAULT_CURSOR_MODEL;
  const effort = options.reasoningEffort ?? (options.model ? undefined : "medium");
  if (!effort) return model;
  if (isCursorParameterizedModel(model)) {
    return withCursorReasoningEffort(model, effort);
  }
  if (isCursorReasoningVariant(model)) return model;
  if (parameterizedCursorEfforts.has(effort)) {
    return withCursorReasoningEffort(model, effort);
  }
  if (!supportsCursorReasoningVariants(model)) return model;
  return cursorReasoningVariant(model, effort) ?? model;
}

export function opencodeModelSpec(modelSpec: string | undefined): { provider?: string; model: string } {
  const rawModel = modelSpec ?? DEFAULT_OPENCODE_MODEL;
  const hashIndex = rawModel.indexOf("#");
  const withoutVariant = hashIndex > 0 ? rawModel.slice(0, hashIndex) : rawModel;
  const slashIndex = withoutVariant.indexOf("/");
  if (slashIndex > 0 && slashIndex < withoutVariant.length - 1) {
    return {
      provider: withoutVariant.slice(0, slashIndex),
      model: withoutVariant.slice(slashIndex + 1),
    };
  }
  return { model: withoutVariant };
}

export function piModelSpec(modelSpec: string | undefined, env: Env): { provider?: string; model: string } {
  const rawModel = modelSpec ?? env.PI_CODING_AGENT_MODEL ?? DEFAULT_PI_MODEL;
  const slashIndex = rawModel.indexOf("/");
  if (slashIndex > 0 && slashIndex < rawModel.length - 1) {
    return {
      provider: rawModel.slice(0, slashIndex),
      model: rawModel.slice(slashIndex + 1),
    };
  }
  return {
    provider: env.PI_CODING_AGENT_PROVIDER,
    model: rawModel,
  };
}

function withGeminiAllow(args: string[], allow: AllowMode | undefined): string[] {
  if (allow === "read-only") {
    return [...args, "--approval-mode", "plan"];
  }
  return [...args, "--approval-mode", "yolo"];
}

function opencodeEnv(
  allow: AllowMode | undefined,
  major: OpencodeMajorVersion,
  model?: string,
): Env | undefined {
  if (major === 2) {
    const config: Record<string, unknown> = {};
    if (model) config.model = model;
    if (allow === "read-only") {
      config.permissions = opencodeV2ReadOnlyPermissions;
      config.policies = opencodeV2ReadOnlyPolicies;
    }
    if (Object.keys(config).length === 0) return undefined;
    return {
      OPENCODE_CONFIG_CONTENT:
        model === undefined && allow === "read-only" ? opencodeV2ReadOnlyConfig : JSON.stringify(config),
    };
  }
  return allow === "read-only" ? { OPENCODE_CONFIG_CONTENT: opencodeReadOnlyConfig } : undefined;
}

function resolveOpencodeVersion(options: BuildOptions, binary: string, env: Env): OpencodeVersionInfo {
  if (options.opencodeVersionInfo) return options.opencodeVersionInfo;
  if (options.opencodeVersion !== undefined) {
    return { major: options.opencodeVersion, supportsArchived: options.opencodeVersion === 2 };
  }
  return detectOpencodeVersionInfo(binary, env);
}

function commandWithOptionalEnv(command: string, args: string[], env: Env | undefined): BuiltCommand {
  return env ? { command, args, env } : { command, args };
}

function buildAcp(options: BuildOptions, env: Env): BuiltCommand {
  const acpCommand = resolveAcpCommand(env);
  const commandEnv = { ...(acpCommand.env ?? {}) };
  if (options.allow) {
    commandEnv.HEADLESS_ACP_ALLOW = options.allow;
  }
  const headlessCommand = commandFromCustom(env.HEADLESS_BIN || "headless");
  const command = headlessCommand.command;
  const modelArgs = options.model ? ["--model", options.model] : [];
  const args = [...headlessCommand.args, "acp-client", ...modelArgs, "--", acpCommand.command, ...acpCommand.args];
  if (Object.keys(commandEnv).length > 0) {
    return { command, args, env: commandEnv, stdinText: options.prompt };
  }
  return { command, args, stdinText: options.prompt };
}

export function agentBinary(agent: Exclude<AgentName, "acp">, env: Env = process.env): string {
  switch (agent) {
    case "antigravity":
      return env.ANTIGRAVITY_CLI_BIN || env.AGY_CLI_BIN || "agy";
    case "claude":
      return claudeCommand(env);
    case "codex":
      return env.CODEX_CLI_BIN || env.CODEX_BIN || "codex";
    case "cursor":
      return env.CURSOR_CLI_BIN || "agent";
    case "gemini":
      return env.GEMINI_CLI_BIN || env.GEMINI_BIN || "gemini";
    case "opencode":
      return env.OPENCODE_CLI_BIN || env.OPENCODE_BIN || "opencode";
    case "pi":
      return env.PI_CODING_AGENT_BIN || "pi";
    case "sakana":
      return env.SAKANA_CLI_BIN || env.SAKANA_BIN || "sakana";
  }
}

function antigravityCommand(env: Env): string {
  return agentBinary("antigravity", env);
}

function withAntigravityEffort(args: string[], effort: ReasoningEffort | undefined): string[] {
  return effort ? [...args, "--effort", effort] : args;
}

function withAntigravityAllow(
  args: string[],
  options: {
    allow?: AllowMode;
    settingsFile?: string;
    isolated?: boolean;
    mode?: "oneshot" | "interactive";
  },
): string[] {
  const { allow, settingsFile, isolated, mode = "oneshot" } = options;
  if (allow === "none" || allow === "mcp") {
    return [
      ...args,
      "--no-server",
      "--disable-slash-commands",
      "--sandbox",
      ...(settingsFile ? ["--settings", settingsFile] : []),
    ];
  }
  if (allow === "read-only") {
    if (mode === "interactive") {
      return [...args, "--mode", "plan", "--sandbox"];
    }
    return [
      ...args,
      "--no-server",
      "--disable-slash-commands",
      "--sandbox",
      ...(settingsFile ? ["--settings", settingsFile] : []),
    ];
  }
  const base = allow === "yolo" || allow === undefined ? [...args, "--dangerously-skip-permissions"] : args;
  return isolated
    ? [...base, "--no-server", "--disable-slash-commands", ...(settingsFile ? ["--settings", settingsFile] : [])]
    : base;
}

function withAddDirs(args: string[], flag: string, addDirs: readonly string[] | undefined): string[] {
  if (!addDirs || addDirs.length === 0) return args;
  return [...args, ...addDirs.flatMap((dir) => [flag, dir])];
}

function prependSystemPrompt(prompt: string, systemPrompt: string | undefined): string {
  const trimmed = systemPrompt?.trim();
  return trimmed ? `${trimmed}\n\n${prompt}` : prompt;
}

function buildAntigravity(options: BuildOptions, env: Env): BuiltCommand {
  const args = withAntigravityEffort(withModel([], options.model), options.reasoningEffort);
  const promptText = prependSystemPrompt(options.prompt, options.systemPrompt);
  args.push("-p", promptText, "--output-format", "stream-json");
  if (options.timeoutSeconds !== undefined) {
    args.push("--print-timeout", `${options.timeoutSeconds}s`);
  }
  args.push(...withAddDirs([], "--add-dir", options.addDirs));
  args.push(
    ...withAntigravityAllow([], {
      allow: options.allow,
      settingsFile: options.mcpRuntime?.antigravitySettingsFile,
      isolated: options.isolated,
      mode: "oneshot",
    }),
  );
  const schemaArg = options.outputSchemaFile ?? options.outputSchemaJson;
  if (schemaArg !== undefined) {
    args.push("--json-schema", schemaArg);
  }
  if (options.sessionMode === "resume" && options.sessionId) {
    args.push("--conversation", options.sessionId);
  } else if (options.sessionMode === "resume") {
    args.push("--continue");
  }
  return { command: antigravityCommand(env), args };
}

function buildInteractiveAntigravity(options: BuildOptions, env: Env): BuiltCommand {
  const args = withAntigravityAllow(
    withAntigravityEffort(withModel([], options.model), options.reasoningEffort),
    { allow: options.allow, mode: "interactive" },
  );
  if (options.sessionMode === "resume" && options.sessionId) {
    args.push("--conversation", options.sessionId);
  } else if (options.sessionMode === "resume") {
    args.push("--continue");
  }
  return { command: antigravityCommand(env), args };
}

function buildInteractiveAcp(_options: BuildOptions, env: Env): BuiltCommand {
  const acpCommand = resolveAcpCommand(env);
  return { command: acpCommand.command, args: acpCommand.args, env: acpCommand.env };
}

function executableExists(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function fileExists(path: string): boolean {
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function pathExecutable(command: string, env: Env): string | undefined {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, command);
    if (executableExists(candidate)) return candidate;
  }
  return undefined;
}

export function claudeCommand(env: Env): string {
  if (env.CLAUDE_CODE_BIN) return env.CLAUDE_CODE_BIN;
  if (env.CLAUDE_BIN) return env.CLAUDE_BIN;

  const homeLocalClaude = env.HOME ? join(env.HOME, ".local", "bin", "claude") : undefined;
  if (!homeLocalClaude || !executableExists(homeLocalClaude)) return "claude";

  const firstPathClaude = pathExecutable("claude", env);
  if (!firstPathClaude || firstPathClaude === homeLocalClaude || firstPathClaude === "/usr/local/bin/claude") {
    return homeLocalClaude;
  }

  return "claude";
}

const MAX_CLAUDE_CONFIG_BYTES = 1024 * 1024;

function claudeConfigHasOauthAccount(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_CLAUDE_CONFIG_BYTES) return false;
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const bytesRead = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const parsed = JSON.parse(buffer.subarray(0, offset).toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const account = (parsed as Record<string, unknown>).oauthAccount;
    return Boolean(account && typeof account === "object" && !Array.isArray(account) && Object.keys(account).length > 0);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function claudeOauthExists(env: Env): boolean {
  if (env.CLAUDE_CODE_OAUTH_TOKEN) return true;
  if (env.CLAUDE_CONFIG_DIR) {
    return (
      fileExists(join(env.CLAUDE_CONFIG_DIR, ".credentials.json")) ||
      fileExists(join(env.CLAUDE_CONFIG_DIR, "auth.json")) ||
      claudeConfigHasOauthAccount(join(env.CLAUDE_CONFIG_DIR, ".claude.json"))
    );
  }
  if (!env.HOME) return false;
  return (
    fileExists(join(env.HOME, ".claude", ".credentials.json")) ||
    fileExists(join(env.HOME, ".claude", "auth.json")) ||
    claudeConfigHasOauthAccount(join(env.HOME, ".claude.json"))
  );
}

function claudeEnv(env: Env): Env | undefined {
  if (env.HEADLESS_CLAUDE_AUTH === "api") return undefined;
  return env.ANTHROPIC_API_KEY !== undefined && claudeOauthExists(env) ? { ANTHROPIC_API_KEY: undefined } : undefined;
}

export const MAX_OUTPUT_SCHEMA_BYTES = 100 * 1024;

export class OutputSchemaError extends Error {
  constructor(
    readonly safeMessage: string,
    path: string,
  ) {
    super(`${safeMessage}: ${path}`);
    this.name = "OutputSchemaError";
  }
}

// Claude takes the schema inline; Codex takes the file path.
function withClaudeOutputSchema(
  args: string[],
  options: Pick<BuildOptions, "outputSchemaFile" | "outputSchemaJson">,
): string[] {
  const schemaJson =
    options.outputSchemaJson ?? (options.outputSchemaFile ? readOutputSchema(options.outputSchemaFile) : undefined);
  return schemaJson !== undefined ? [...args, "--json-schema", schemaJson] : args;
}

function readBoundedRegularFile(path: string, maxBytes: number): string {
  const openFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(path, openFlags);
  } catch {
    throw new OutputSchemaError("--output-schema file cannot be read", path);
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw new OutputSchemaError("--output-schema file must be a regular file", path);
    }
    if (stats.size > maxBytes) {
      throw new OutputSchemaError(`--output-schema file exceeds ${maxBytes}-byte limit`, path);
    }
    const chunks: Buffer[] = [];
    const scratch = Buffer.allocUnsafe(Math.min(16 * 1024, maxBytes + 1));
    let total = 0;
    while (true) {
      let bytesRead: number;
      try {
        bytesRead = readSync(fd, scratch, 0, Math.min(scratch.length, maxBytes + 1 - total), null);
      } catch {
        throw new OutputSchemaError("--output-schema file cannot be read", path);
      }
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new OutputSchemaError(`--output-schema file exceeds ${maxBytes}-byte limit`, path);
      }
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export function readOutputSchema(path: string): string {
  const text = readBoundedRegularFile(path, MAX_OUTPUT_SCHEMA_BYTES);
  let schema: unknown;
  try {
    schema = JSON.parse(text);
  } catch {
    throw new OutputSchemaError("--output-schema file is not valid JSON", path);
  }
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    throw new OutputSchemaError("--output-schema file must hold a JSON object", path);
  }
  const serialized = JSON.stringify(schema);
  if (Buffer.byteLength(serialized, "utf8") > MAX_OUTPUT_SCHEMA_BYTES) {
    throw new OutputSchemaError(`--output-schema file exceeds ${MAX_OUTPUT_SCHEMA_BYTES}-byte limit`, path);
  }
  return serialized;
}

function buildClaudeCommand(
  args: string[],
  env: Env,
  allow: AllowMode | undefined,
  extra?: Pick<BuiltCommand, "stdinFile" | "stdinText">,
  isolated?: boolean,
): BuiltCommand {
  const lockedDown = allow === "none" || allow === "mcp";
  const commandEnv = lockedDown
    ? { ...claudeEnv(env), ...claudeNoToolsEnv }
    : isolated
      ? { ...claudeEnv(env), CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" }
      : claudeEnv(env);
  return { ...commandWithOptionalEnv(claudeCommand(env), args, commandEnv), ...extra };
}

function buildClaude(options: BuildOptions, env: Env): BuiltCommand {
  const args = withClaudeSettings(withClaudeModel([], options.model ?? defaultClaudeModel), {
    fast: options.fast,
    allow: options.allow,
    isolated: options.isolated,
  });
  args.push("-p");
  if (options.sessionMode === "resume" && options.sessionId) {
    args.push("--resume", options.sessionId);
  } else if (options.sessionMode === "new" && options.sessionId) {
    args.push("--session-id", options.sessionId);
  }

  const extraClaudeArgs = [
    ...withClaudeEffort([], options.reasoningEffort),
    ...withClaudeAllow([], options.allow, options),
    ...withAddDirs([], "--add-dir", options.addDirs),
    ...(options.isolated && options.allow !== "none" && options.allow !== "mcp"
      ? [
          "--strict-mcp-config",
          "--disable-slash-commands",
          "--setting-sources",
          "",
          "--no-chrome",
          "--no-session-persistence",
        ]
      : []),
    ...(options.maxTurns !== undefined ? ["--max-turns", String(options.maxTurns)] : []),
    ...(options.systemPrompt !== undefined ? ["--system-prompt", options.systemPrompt] : []),
    ...withClaudeOutputSchema([], options),
  ];

  if (options.promptFile) {
    args.push("--output-format", "stream-json", "--verbose", ...extraClaudeArgs);
    return buildClaudeCommand(args, env, options.allow, { stdinFile: options.promptFile }, options.isolated);
  }

  // Locked-down prompts may contain untrusted text: on stdin they cannot be read as a Claude option.
  const promptOnStdin = options.allow === "none" || options.allow === "mcp";
  args.push(...(promptOnStdin ? [] : [options.prompt]), "--output-format", "stream-json", "--verbose", ...extraClaudeArgs);
  return buildClaudeCommand(
    args,
    env,
    options.allow,
    promptOnStdin ? { stdinText: options.prompt } : undefined,
    options.isolated,
  );
}

function codexModel(options: BuildOptions, env: Env): string | undefined {
  return options.model || env.CODEX_MODEL || (options.profile ? undefined : defaultCodexModel);
}

function buildCodex(options: BuildOptions, env: Env): BuiltCommand {
  const model = codexModel(options, env);
  const args = [
    ...(options.allow === "none" || options.allow === "mcp"
      ? ["--no-daemon", "--sandbox", "read-only", "--ask-for-approval", "never"]
      : [
          ...(options.isolated ? ["--no-daemon"] : []),
          ...(options.allow === "read-only"
            ? ["--sandbox", "read-only", "--ask-for-approval", "never", "--search"]
            : ["--dangerously-bypass-approvals-and-sandbox"]),
        ]),
    ...(options.profile ? ["--profile", options.profile] : []),
    ...withAddDirs([], "--add-dir", options.addDirs),
    "exec",
    ...(options.sessionMode === "resume" && options.sessionId ? ["resume"] : []),
    ...(options.allow === "mcp" ? ["--no-subagents"] : []),
    ...withModel([], model),
    ...withCodexServiceTier([], options.fast),
    ...(options.reasoningEffort ? ["-c", `model_reasoning_effort="${options.reasoningEffort}"`] : []),
    "--json",
    "--skip-git-repo-check",
    ...(options.allow === "none"
      ? codexNoToolsArgs
      : options.allow === "mcp"
        ? [
            "--ephemeral",
            "--ignore-rules",
            ...codexMcpDisabledFeatures.flatMap((feature) => ["--disable", feature]),
          ]
        : options.isolated
          ? [
              "--ephemeral",
              "--ignore-user-config",
              "--ignore-rules",
              "-c",
              "project_doc_max_bytes=0",
              ...codexIsolatedDisabledFeatures.flatMap((feature) => ["--disable", feature]),
            ]
          : []),
    ...(options.outputSchemaFile ? ["--output-schema", options.outputSchemaFile] : []),
  ];
  if (options.sessionMode === "resume" && options.sessionId) {
    args.push(options.sessionId);
  }

  const command = agentBinary("codex", env);
  if (options.promptFile && !options.systemPrompt) {
    args.push("-");
    return { command, args, stdinFile: options.promptFile };
  }

  args.push("-");
  return { command, args, stdinText: prependSystemPrompt(options.prompt, options.systemPrompt) };
}

function buildInteractiveCodex(options: BuildOptions, env: Env): BuiltCommand {
  const model = codexModel(options, env);
  const args =
    options.allow === "read-only"
      ? ["--sandbox", "read-only", "--ask-for-approval", "never", "--search"]
      : options.allow === "yolo" || options.allow === undefined
        ? ["--dangerously-bypass-approvals-and-sandbox"]
        : [];
  if (options.profile) {
    args.push("--profile", options.profile);
  }
  args.push(...withModel([], model));
  args.push(...withCodexServiceTier([], options.fast));
  if (options.reasoningEffort) {
    args.push("-c", `model_reasoning_effort="${options.reasoningEffort}"`);
  }
  if (options.sessionMode === "resume" && options.sessionId) {
    args.push("resume", options.sessionId, options.prompt);
  } else {
    args.push(options.prompt);
  }
  return { command: agentBinary("codex", env), args };
}

function buildCursor(options: BuildOptions, env: Env): BuiltCommand {
  const command = agentBinary("cursor", env);
  const args = ["-p", "--trust", ...withCursorAllow([], options.allow), "--output-format", "stream-json"];
  const model = cursorModel(options);

  if (options.sessionId && (options.sessionMode === "resume" || options.sessionMode === "new")) {
    args.push("--resume", options.sessionId);
  }
  args.push("--model", model);
  if (options.allow === "read-only") {
    args.push("--mode", "plan");
  }

  args.push(options.prompt);
  return { command, args };
}

function buildInteractiveCursor(options: BuildOptions, env: Env): BuiltCommand {
  const command = agentBinary("cursor", env);
  const args: string[] = [];
  const model = cursorModel(options);

  if (options.sessionId && (options.sessionMode === "resume" || options.sessionMode === "new")) {
    args.push("--resume", options.sessionId);
  }
  args.push("--model", model);
  if (options.allow === "yolo" || options.allow === undefined) {
    args.push("--force");
  }
  if (options.allow === "read-only") {
    args.push("--mode", "plan");
  }
  args.push(options.prompt);

  return { command, args };
}

function buildGemini(options: BuildOptions, env: Env): BuiltCommand {
  const command = agentBinary("gemini", env);
  const args = withModel([], options.model ?? DEFAULT_GEMINI_MODEL);
  args.push("--skip-trust");
  if (options.sessionMode === "resume" && options.sessionId) {
    args.push("--resume", options.sessionId);
  }

  if (options.promptFile) {
    args.push(
      ...withAddDirs([], "--include-directories", options.addDirs),
      "--prompt",
      "",
      "--output-format",
      "stream-json",
      ...withGeminiAllow([], options.allow),
    );
    return { command, args, stdinFile: options.promptFile };
  }

  args.push(
    ...withAddDirs([], "--include-directories", options.addDirs),
    "-p",
    options.prompt,
    "--output-format",
    "stream-json",
    ...withGeminiAllow([], options.allow),
  );
  return { command, args };
}

function buildInteractiveGemini(options: BuildOptions, env: Env): BuiltCommand {
  const args = withModel([], options.model ?? DEFAULT_GEMINI_MODEL);
  args.push("--skip-trust");
  if (options.sessionMode === "resume" && options.sessionId) {
    args.push("--resume", options.sessionId);
  } else if (options.sessionMode === "new" && options.sessionId) {
    args.push("--session-id", options.sessionId);
  }
  args.push(...withGeminiAllow([], options.allow));
  args.push(options.prompt);
  return { command: agentBinary("gemini", env), args };
}

function buildOpencode(options: BuildOptions, env: Env): BuiltCommand {
  const command = agentBinary("opencode", env);
  const { major, supportsArchived } = resolveOpencodeVersion(options, command, env);
  const args = major === 2 ? ["run", "--standalone", "--format", "json"] : ["run", "--format", "json"];
  const { model, variant } = formatOpencodeModel(
    options.model ?? DEFAULT_OPENCODE_MODEL,
    options.reasoningEffort,
    major,
  );

  args.push("--model", model);
  if (variant) {
    args.push("--variant", variant);
  }
  if (options.allow === "yolo" || options.allow === undefined) {
    args.push(major === 2 ? "--auto" : "--dangerously-skip-permissions");
  }
  if (options.sessionMode === "resume" && options.sessionId) {
    args.push("--session", options.sessionId);
  } else if (options.sessionMode === "new" && options.sessionAlias) {
    args.push("--title", options.sessionAlias);
  } else if (!options.sessionMode) {
    // One-shot runs are ephemeral: archive in v2 (>= 2.2.6) to keep the session list clean and pass a static
    // title so OpenCode skips the extra LLM call to auto-generate one.
    if (supportsArchived) {
      args.push("--archived");
    }
    args.push("--title", "headless");
  }
  args.push(options.prompt);

  return commandWithOptionalEnv(command, args, opencodeEnv(options.allow, major));
}

function buildInteractiveOpencode(options: BuildOptions, env: Env): BuiltCommand {
  const command = agentBinary("opencode", env);
  const { major } = resolveOpencodeVersion(options, command, env);
  const rawModel = options.model ?? DEFAULT_OPENCODE_MODEL;
  if (major === 2) {
    const { model } = formatOpencodeModel(rawModel, options.reasoningEffort, 2);
    const args = ["--standalone"];
    if (options.allow === "yolo" || options.allow === undefined) {
      args.push("--auto");
    }
    return commandWithOptionalEnv(command, args, opencodeEnv(options.allow, 2, model));
  }
  const args = withModel([], rawModel);
  if (options.allow === "yolo" || options.allow === undefined) {
    args.push("--dangerously-skip-permissions");
  }
  return commandWithOptionalEnv(command, args, opencodeEnv(options.allow, 1));
}

export function buildInteractiveOpencodeRun(options: BuildOptions, env: Env = process.env): BuiltCommand {
  const command = agentBinary("opencode", env);
  const { major } = resolveOpencodeVersion(options, command, env);
  if (major === 2) {
    const { model } = formatOpencodeModel(
      options.model ?? DEFAULT_OPENCODE_MODEL,
      options.reasoningEffort,
      2,
    );
    const args = ["--standalone"];
    if (options.allow === "yolo" || options.allow === undefined) {
      args.push("--auto");
    }
    if (options.sessionId && (options.sessionMode === "new" || options.sessionMode === "resume")) {
      args.push("--session", options.sessionId);
    }
    if (options.prompt) {
      args.push("--prompt", options.prompt);
    }
    return commandWithOptionalEnv(command, args, opencodeEnv(options.allow, 2, model));
  }

  const args = ["run", "--interactive"];
  const { model, variant } = formatOpencodeModel(
    options.model ?? DEFAULT_OPENCODE_MODEL,
    options.reasoningEffort,
    1,
  );

  args.push("--model", model);
  if (variant) {
    args.push("--variant", variant);
  }
  if (options.allow === "yolo" || options.allow === undefined) {
    args.push("--dangerously-skip-permissions");
  }
  if (options.sessionMode === "resume" && options.sessionId) {
    args.push("--session", options.sessionId);
  } else if (options.sessionMode === "new" && options.sessionTitle) {
    args.push("--title", options.sessionTitle);
  }
  args.push(options.prompt);

  return commandWithOptionalEnv(command, args, opencodeEnv(options.allow, 1));
}

function piThinkingLevel(effort: ReasoningEffort): string {
  return effort === "none" ? "off" : effort;
}

function buildPi(options: BuildOptions, env: Env): BuiltCommand {
  const command = agentBinary("pi", env);
  const args = options.sessionMode ? ["--mode", "json"] : ["--no-session", "--mode", "json"];
  const { provider, model } = piModelSpec(options.model, env);

  if (provider) {
    args.push("--provider", provider);
  }
  args.push("--model", model);
  if (env.PI_CODING_AGENT_MODELS) {
    args.push("--models", env.PI_CODING_AGENT_MODELS);
  }
  if (options.reasoningEffort) {
    args.push("--thinking", piThinkingLevel(options.reasoningEffort));
  }
  if (options.sessionMode === "resume" && options.sessionId) {
    args.push("--session", options.sessionId);
  }
  if (options.allow === "read-only") {
    args.push("--tools", "read,grep,find,ls");
  } else if (options.allow === "yolo" || options.allow === undefined) {
    args.push("--tools", "read,bash,edit,write");
  }

  args.push(options.prompt);
  return { command, args };
}

function buildInteractivePi(options: BuildOptions, env: Env): BuiltCommand {
  const command = agentBinary("pi", env);
  const args: string[] = [];
  const { provider, model } = piModelSpec(options.model, env);

  if (provider) {
    args.push("--provider", provider);
  }
  args.push("--model", model);
  if (env.PI_CODING_AGENT_MODELS) {
    args.push("--models", env.PI_CODING_AGENT_MODELS);
  }
  if (options.reasoningEffort) {
    args.push("--thinking", piThinkingLevel(options.reasoningEffort));
  }
  if (options.sessionMode === "resume" && options.sessionId) {
    args.push("--session", options.sessionId);
  } else if (options.sessionMode === "new" && options.sessionDir) {
    args.push("--session-dir", options.sessionDir);
  }
  if (options.allow === "read-only") {
    args.push("--tools", "read,grep,find,ls");
  } else if (options.allow === "yolo" || options.allow === undefined) {
    args.push("--tools", "read,bash,edit,write");
  }
  args.push(options.prompt);

  return { command, args };
}

function sakanaModel(options: Pick<BuildOptions, "model">, env: Env): string {
  return options.model || env.SAKANA_MODEL || DEFAULT_SAKANA_MODEL;
}

function withSakanaAllow(args: string[], allow: AllowMode | undefined): string[] {
  if (allow === "read-only") {
    return [...args, "--permission-mode", "read-only", "--deny-network"];
  }
  return allow === "yolo" || allow === undefined ? [...args, "--yolo"] : args;
}

function buildSakana(options: BuildOptions, env: Env): BuiltCommand {
  const args = withModel([], sakanaModel(options, env));
  if (options.reasoningEffort) {
    args.push("--effort", options.reasoningEffort);
  }
  args.push(...withSakanaAllow([], options.allow), "exec", "--json", "-");
  const command = agentBinary("sakana", env);
  if (options.promptFile) {
    return { command, args, stdinFile: options.promptFile };
  }
  return { command, args, stdinText: options.prompt };
}

function buildInteractiveSakana(options: BuildOptions, env: Env): BuiltCommand {
  const args = withModel([], sakanaModel(options, env));
  if (options.reasoningEffort) {
    args.push("--effort", options.reasoningEffort);
  }
  args.push(...withSakanaAllow([], options.allow));
  if (options.sessionMode === "resume" && options.sessionId) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(options.sessionId)) {
      throw new Error(`invalid sakana session id: ${options.sessionId}`);
    }
    args.push("resume", options.sessionId);
  }
  return { command: agentBinary("sakana", env), args };
}

const harnesses: Record<AgentName, AgentHarness> = {
  acp: {
    name: "acp",
    promptFileMode: "argument",
    configRelDir: ".config/acp",
    workspaceConfigRelDir: ".acp",
    seedPaths: [".config/acp"],
    buildCommand: buildAcp,
    buildInteractiveCommand: buildInteractiveAcp,
  },
  antigravity: {
    name: "antigravity",
    promptFileMode: "argument",
    configRelDir: ".gemini/antigravity-cli",
    workspaceConfigRelDir: ".agents",
    seedPaths: [".gemini/antigravity-cli", ".gemini/config"],
    dockerSeedFiles: {
      ".gemini/antigravity-cli": [
        "antigravity-oauth-token",
        "settings.json",
        "installation_id",
        "jetski_state.pbtxt",
      ],
    },
    buildCommand: buildAntigravity,
    buildInteractiveCommand: buildInteractiveAntigravity,
  },
  claude: {
    name: "claude",
    promptFileMode: "stdin",
    configRelDir: ".claude",
    workspaceConfigRelDir: ".claude",
    seedPaths: [".claude.json", ".claude/settings.json", ".claude/.credentials.json", ".claude/auth.json"],
    buildCommand: buildClaude,
    buildInteractiveCommand: (options, env) => {
      const args = withClaudeSettings(withClaudeModel([], options.model ?? defaultClaudeModel), {
        fast: options.fast,
        allow: options.allow,
      });
      if (options.sessionMode === "new" && options.sessionId) {
        args.push("--session-id", options.sessionId);
      }
      args.push(...withClaudeEffort([], options.reasoningEffort));
      args.push(...withClaudeAllow([], options.allow));
      args.push(options.prompt);
      return buildClaudeCommand(args, env, options.allow);
    },
  },
  codex: {
    name: "codex",
    promptFileMode: "stdin",
    configRelDir: ".codex",
    workspaceConfigRelDir: ".codex",
    seedPaths: [".codex/auth.json", ".codex/config.toml"],
    buildCommand: buildCodex,
    buildInteractiveCommand: buildInteractiveCodex,
  },
  cursor: {
    name: "cursor",
    promptFileMode: "argument",
    configRelDir: ".cursor",
    workspaceConfigRelDir: ".cursor",
    seedPaths: [".cursor/cli-config.json"],
    buildCommand: buildCursor,
    buildInteractiveCommand: buildInteractiveCursor,
  },
  gemini: {
    name: "gemini",
    promptFileMode: "stdin",
    configRelDir: ".gemini",
    workspaceConfigRelDir: ".gemini",
    seedPaths: [
      ".gemini/google_accounts.json",
      ".gemini/settings.json",
      ".gemini/state.json",
      ".gemini/trustedFolders.json",
      ".gemini/installation_id",
    ],
    buildCommand: buildGemini,
    buildInteractiveCommand: buildInteractiveGemini,
  },
  opencode: {
    name: "opencode",
    promptFileMode: "argument",
    configRelDir: ".config/opencode",
    workspaceConfigRelDir: ".opencode",
    seedPaths: [".config/opencode"],
    buildCommand: buildOpencode,
    buildInteractiveCommand: buildInteractiveOpencode,
  },
  pi: {
    name: "pi",
    promptFileMode: "argument",
    configRelDir: ".pi/agent",
    workspaceConfigRelDir: ".pi/agent",
    seedPaths: [".pi/agent/auth.json", ".pi/agent/settings.json"],
    buildCommand: buildPi,
    buildInteractiveCommand: buildInteractivePi,
  },
  sakana: {
    name: "sakana",
    promptFileMode: "stdin",
    configRelDir: ".sakana",
    workspaceConfigRelDir: ".sakana",
    seedPaths: [".sakana/config.toml", ".sakana/credentials.json", ".sakana/providers.json"],
    buildCommand: buildSakana,
    buildInteractiveCommand: buildInteractiveSakana,
  },
};

export function listAgents(): AgentName[] {
  return [...agentOrder];
}

export function isAgentName(value: string): value is AgentName {
  return Object.hasOwn(harnesses, value);
}

export function getAgentHarness(name: AgentName): AgentHarness {
  return harnesses[name];
}

export function getAgentConfig(name: AgentName): AgentConfig {
  const {
    buildCommand: _buildCommand,
    buildInteractiveCommand: _buildInteractiveCommand,
    ...config
  } = harnesses[name];
  return {
    ...config,
    seedPaths: [...config.seedPaths],
    ...(config.dockerSeedFiles
      ? {
          dockerSeedFiles: Object.fromEntries(
            Object.entries(config.dockerSeedFiles).map(([path, files]) => [path, [...files]]),
          ),
        }
      : {}),
  };
}

export function supportsAllowNone(name: AgentName): boolean {
  return toolFreeAgents.includes(name);
}

export function supportsAllowMcp(name: AgentName): boolean {
  return mcpOnlyAgents.includes(name);
}

export function supportsOutputSchema(name: AgentName): boolean {
  return outputSchemaAgents.includes(name);
}

export function parseClaudeVersion(output: string): [number, number, number] | undefined {
  const match = output.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemver(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function assertClaudeToolFreeVersion(env: Env = process.env): void {
  let output: string;
  try {
    output = execFileSync(claudeCommand(env), ["--version"], {
      env: env as NodeJS.ProcessEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5_000,
    });
  } catch {
    throw new Error(
      `--allow none requires Claude Code >= ${MIN_CLAUDE_TOOL_FREE_VERSION} (could not determine claude version)`,
    );
  }
  const version = parseClaudeVersion(output);
  if (!version) {
    throw new Error(
      `--allow none requires Claude Code >= ${MIN_CLAUDE_TOOL_FREE_VERSION} (could not determine claude version)`,
    );
  }
  if (compareSemver(version, minClaudeToolFreeVersion) < 0) {
    throw new Error(
      `--allow none requires Claude Code >= ${MIN_CLAUDE_TOOL_FREE_VERSION} (found ${version.join(".")}); older versions still expand @path file mentions`,
    );
  }
}

function formatList(items: readonly string[]): string {
  if (items.length <= 2) return items.join(" and ");
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

export function supportsAddDir(name: AgentName): boolean {
  return addDirAgents.includes(name);
}

export function supportsIsolated(name: AgentName): boolean {
  return isolatedAgents.includes(name);
}

function validateToolFreeOptions(name: AgentName, options: BuildOptions): void {
  if (options.addDirs && options.addDirs.length > 0 && !supportsAddDir(name)) {
    throw new Error(`--add-dir is supported only by ${formatList(addDirAgents)}`);
  }
  if (options.addDirs && options.addDirs.length > 0 && (options.allow === "none" || options.allow === "mcp")) {
    throw new Error("--add-dir cannot be used with --allow none or --allow mcp");
  }
  if (options.isolated && !supportsIsolated(name)) {
    throw new Error(`--isolated is supported only by ${formatList(isolatedAgents)}`);
  }
  if (options.isolated && options.profile !== undefined) {
    throw new Error("--isolated cannot be used with --profile");
  }
  if (
    options.isolated &&
    (options.sessionMode !== undefined || options.sessionAlias !== undefined || options.sessionId !== undefined)
  ) {
    throw new Error("--isolated cannot be used with --session");
  }
  if (options.allow === "none" && !supportsAllowNone(name)) {
    throw new Error(`--allow none is supported only by ${formatList(toolFreeAgents)}`);
  }
  if (options.allow === "none" && options.profile !== undefined) {
    throw new Error("--allow none cannot be used with --profile; it skips the Codex user config that defines profiles");
  }
  if (
    options.allow === "none" &&
    (options.sessionMode !== undefined || options.sessionAlias !== undefined || options.sessionId !== undefined)
  ) {
    throw new Error("--allow none cannot be used with --session");
  }
  const hasMcp = options.mcpConfigFile !== undefined || options.mcpConfig !== undefined;
  if (options.allow === "mcp" && !supportsAllowMcp(name)) {
    throw new Error(`--allow mcp is supported only by ${formatList(mcpOnlyAgents)}`);
  }
  if (options.allow === "mcp" && !hasMcp) {
    throw new Error("--allow mcp requires --mcp-config");
  }
  if (hasMcp && options.allow !== "mcp") {
    throw new Error("--mcp-config requires --allow mcp");
  }
  if (options.allow === "mcp" && options.profile !== undefined) {
    throw new Error("--allow mcp cannot be used with --profile; it uses an isolated Codex config");
  }
  if (
    options.allow === "mcp" &&
    (options.sessionMode !== undefined || options.sessionAlias !== undefined || options.sessionId !== undefined)
  ) {
    throw new Error("--allow mcp cannot be used with --session");
  }
  if (options.allow === "mcp" && options.mcpConfigFile !== undefined && options.mcpConfig === undefined) {
    readMcpConfig(options.mcpConfigFile);
  }
  if ((options.outputSchemaFile !== undefined || options.outputSchemaJson !== undefined) && !supportsOutputSchema(name)) {
    throw new Error(`--output-schema is supported only by ${formatList(outputSchemaAgents)}`);
  }
  if (
    (name === "codex" || name === "antigravity") &&
    options.outputSchemaFile !== undefined &&
    options.outputSchemaJson === undefined
  ) {
    readOutputSchema(options.outputSchemaFile);
  }
}

export function buildAgentCommand(name: AgentName, options: BuildOptions, env: Env = process.env): BuiltCommand {
  validateProfileAgent(name, options.profile);
  validateToolFreeOptions(name, options);
  if (
    name === "sakana" &&
    (options.sessionMode !== undefined || options.sessionAlias !== undefined || options.sessionId !== undefined)
  ) {
    throw new Error("--session is not supported for one-shot sakana runs; use --tmux --session instead");
  }
  return getAgentHarness(name).buildCommand(options, env);
}

export function buildInteractiveAgentCommand(
  name: AgentName,
  options: BuildOptions,
  env: Env = process.env,
): BuiltCommand {
  validateProfileAgent(name, options.profile);
  if (options.addDirs && options.addDirs.length > 0) {
    throw new Error("--add-dir cannot be used with --tmux");
  }
  if (options.isolated) {
    throw new Error("--isolated cannot be used with --tmux");
  }
  if (options.allow === "none") {
    throw new Error("--allow none cannot be used with --tmux");
  }
  if (options.allow === "mcp" || options.mcpConfigFile !== undefined || options.mcpConfig !== undefined) {
    throw new Error("--allow mcp cannot be used with --tmux");
  }
  if (options.outputSchemaFile !== undefined || options.outputSchemaJson !== undefined) {
    throw new Error("--output-schema cannot be used with --tmux");
  }
  return getAgentHarness(name).buildInteractiveCommand(options, env);
}

function validateProfileAgent(name: AgentName, profile: string | undefined): void {
  if (profile !== undefined && name !== "codex") {
    throw new Error("--profile is supported only by codex");
  }
  if (profile !== undefined) validateCodexProfileName(profile);
}

// How each harness lets `--tmux --wait` identify this run's native transcript
// without injecting a marker into the executed prompt. See WaitTier in types.ts
// for what each tier means and how the interactive builders consume it.
const waitTiers: Record<AgentName, WaitTier> = {
  antigravity: "claim", // claim the new brain/<conversation>/transcript.jsonl under a launch lock
  claude: "pin", // --session-id <uuid>
  gemini: "pin", // --session-id <uuid>
  cursor: "mint", // create-chat mints an id, then --resume <id>
  opencode: "tag", // --title <uuid>, resolved via the session store
  pi: "dir", // --session-dir <unique dir>
  codex: "claim", // no caller-assignable id; claim the new transcript under a launch lock
  sakana: "claim", // no caller-assignable id; claim the new <workspace>/.sakana/sessions/<id>.jsonl under a launch lock
  acp: "claim", // generic ACP harness has no shared id mechanism
};

export function waitTierForAgent(name: AgentName): WaitTier {
  return waitTiers[name];
}
