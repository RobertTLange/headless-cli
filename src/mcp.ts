import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { setupAntigravityStatusLineCapture } from "./antigravity-usage.js";
import { quoteArg } from "./shell.js";
import type { AgentName, Env } from "./types.js";

export const MAX_MCP_CONFIG_BYTES = 100 * 1024;
export const DEFAULT_MCP_TOOL_TIMEOUT_SEC = 1560;
export const DEFAULT_MCP_STARTUP_TIMEOUT_SEC = 60;

const SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TOOL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface McpServerConfig {
  command: string;
  args: string[];
  env?: Record<string, string>;
  allowedTools?: string[];
  deniedTools?: string[];
  toolTimeoutSec?: number;
  startupTimeoutSec?: number;
}

export interface McpConfig {
  mcpServers: Record<string, McpServerConfig>;
}

export interface McpRuntimePatch {
  claudeMcpConfigFile?: string;
  antigravitySettingsFile?: string;
}

export interface PreparedMcpRuntime {
  patch: McpRuntimePatch;
  commandEnv: Env;
  readUsageTrace?: () => string;
  cleanup(): void;
}

export interface AntigravityOverlayOptions {
  captureUsage?: boolean;
  sessionState?: "ephemeral" | "preserve";
}

export class McpConfigError extends Error {
  constructor(
    readonly safeMessage: string,
    path?: string,
  ) {
    super(path ? `${safeMessage}: ${path}` : safeMessage);
    this.name = "McpConfigError";
  }
}

const ANTIGRAVITY_DENIED_RULES = [
  "command(*)",
  "run_command(*)",
  "write_file(*)",
  "write_to_file(*)",
  "edit_file(*)",
  "replace_file_content(*)",
  "multi_replace_file_content(*)",
  "sed_file(*)",
  "notebook_edit(*)",
  "notebook_execution(*)",
  "search_web(*)",
  "read_url_content(*)",
  "invoke_subagent(*)",
  "define_subagent(*)",
  "manage_subagents(*)",
  "run_workflow(*)",
  "swarm(*)",
  "schedule(*)",
  "generate_image(*)",
  "delete_knowledge(*)",
  "open_browser_url(*)",
  "read_browser_page(*)",
  "execute_browser_javascript(*)",
  "browser_subagent(*)",
  "browser_click_element(*)",
  "browser_input(*)",
  "browser_get_dom(*)",
  "browser_get_network_request(*)",
  "browser_list_network_requests(*)",
];

const ANTIGRAVITY_TOOL_FREE_DENIED_RULES = [
  ...ANTIGRAVITY_DENIED_RULES,
  "read_file(*)",
  "view_file(*)",
  "list_dir(*)",
  "find_by_name(*)",
  "grep_search(*)",
  "call_mcp_tool(*)",
  "mcp(*)",
  "list_resources(*)",
  "read_resource(*)",
  "execute_url(*)",
  "read_url(*)",
  "ask_question(*)",
  "ask_permission(*)",
  "ask_custom_permission(*)",
  "command_status(*)",
  "send_command_input(*)",
  "send_message(*)",
  "manage_inbox(*)",
  "manage_task(*)",
  "wait(*)",
  "wait_5_seconds(*)",
  "search_marketplace(*)",
  "list_permissions(*)",
  "list_plugin_accounts(*)",
  "browser_drag_pixel_to_pixel(*)",
  "browser_mouse_down(*)",
  "browser_mouse_up(*)",
  "browser_move_mouse(*)",
  "browser_press_key(*)",
  "browser_refresh_page(*)",
  "browser_resize_window(*)",
  "browser_scroll(*)",
  "browser_scroll_dom(*)",
  "browser_select_option(*)",
  "capture_browser_console_logs(*)",
  "capture_browser_screenshot(*)",
  "click_browser_pixel(*)",
  "list_browser_pages(*)",
];

const ANTIGRAVITY_READ_ONLY_TOOLS = [
  "read_file",
  "view_file",
  "list_dir",
  "find_by_name",
  "grep_search",
  "view_file_outline",
  "view_code_item",
] as const;

const ANTIGRAVITY_READ_ONLY_TOOL_RULES = new Set(ANTIGRAVITY_READ_ONLY_TOOLS.map((tool) => `${tool}(*)`));

const ANTIGRAVITY_OVERLAY_AUTH_FILES = [
  "antigravity-oauth-token",
  "installation_id",
  "jetski_state.pbtxt",
] as const;

const ANTIGRAVITY_SESSION_STATE_DIRS = ["brain", "cache", "conversations"] as const;

const ANTIGRAVITY_SESSION_STATE_FILES = [
  "conversation_summaries.db",
  "conversation_summaries.db-wal",
  "conversation_summaries.db-shm",
  "history.jsonl",
] as const;

function readBoundedRegularFile(path: string, maxBytes: number): string {
  const openFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(path, openFlags);
  } catch {
    throw new McpConfigError("--mcp-config file cannot be read", path);
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw new McpConfigError("--mcp-config file must be a regular file", path);
    }
    if (stats.size > maxBytes) {
      throw new McpConfigError(`--mcp-config file exceeds ${maxBytes}-byte limit`, path);
    }
    const chunks: Buffer[] = [];
    const scratch = Buffer.allocUnsafe(Math.min(16 * 1024, maxBytes + 1));
    let total = 0;
    while (true) {
      let bytesRead: number;
      try {
        bytesRead = readSync(fd, scratch, 0, Math.min(scratch.length, maxBytes + 1 - total), null);
      } catch {
        throw new McpConfigError("--mcp-config file cannot be read", path);
      }
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new McpConfigError(`--mcp-config file exceeds ${maxBytes}-byte limit`, path);
      }
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function parseToolList(value: unknown, field: string, serverName: string, path: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new McpConfigError(`--mcp-config server "${serverName}" ${field} must be a string array`, path);
  }
  const tools: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !TOOL_NAME_PATTERN.test(item)) {
      throw new McpConfigError(`--mcp-config server "${serverName}" has invalid tool name in ${field}`, path);
    }
    tools.push(item);
  }
  return tools;
}

function parsePositiveInt(value: unknown, field: string, serverName: string, path: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new McpConfigError(`--mcp-config server "${serverName}" ${field} must be a positive integer`, path);
  }
  return value;
}

export function readMcpConfig(path: string): McpConfig {
  const text = readBoundedRegularFile(path, MAX_MCP_CONFIG_BYTES);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new McpConfigError("--mcp-config file is not valid JSON", path);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new McpConfigError("--mcp-config file must hold a JSON object", path);
  }
  const rawServers = (parsed as Record<string, unknown>).mcpServers;
  if (!rawServers || typeof rawServers !== "object" || Array.isArray(rawServers)) {
    throw new McpConfigError("--mcp-config file must define an mcpServers object", path);
  }
  const entries = Object.entries(rawServers as Record<string, unknown>);
  if (entries.length === 0) {
    throw new McpConfigError("--mcp-config must define at least one MCP server", path);
  }

  const mcpServers: Record<string, McpServerConfig> = {};
  for (const [name, raw] of entries) {
    if (!SERVER_NAME_PATTERN.test(name)) {
      throw new McpConfigError(`--mcp-config has invalid server name: ${name}`, path);
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new McpConfigError(`--mcp-config server "${name}" must be an object`, path);
    }
    const spec = raw as Record<string, unknown>;
    if (typeof spec.command !== "string" || !spec.command.trim()) {
      throw new McpConfigError(`--mcp-config server "${name}" must specify a non-empty command`, path);
    }
    let args: string[] = [];
    if (spec.args !== undefined) {
      if (!Array.isArray(spec.args) || spec.args.some((item) => typeof item !== "string")) {
        throw new McpConfigError(`--mcp-config server "${name}" args must be a string array`, path);
      }
      args = [...spec.args];
    }
    let serverEnv: Record<string, string> | undefined;
    if (spec.env !== undefined) {
      if (!spec.env || typeof spec.env !== "object" || Array.isArray(spec.env)) {
        throw new McpConfigError(`--mcp-config server "${name}" env must be a string map`, path);
      }
      serverEnv = {};
      for (const [key, val] of Object.entries(spec.env as Record<string, unknown>)) {
        if (typeof val !== "string") {
          throw new McpConfigError(`--mcp-config server "${name}" env.${key} must be a string`, path);
        }
        serverEnv[key] = val;
      }
    }
    const allowedTools = parseToolList(spec.allowedTools, "allowedTools", name, path);
    const deniedTools = parseToolList(spec.deniedTools, "deniedTools", name, path);
    const toolTimeoutSec = parsePositiveInt(spec.toolTimeoutSec, "toolTimeoutSec", name, path);
    const startupTimeoutSec = parsePositiveInt(spec.startupTimeoutSec, "startupTimeoutSec", name, path);

    mcpServers[name] = {
      command: spec.command,
      args,
      ...(serverEnv ? { env: serverEnv } : {}),
      ...(allowedTools !== undefined ? { allowedTools } : {}),
      ...(deniedTools !== undefined ? { deniedTools } : {}),
      ...(toolTimeoutSec !== undefined ? { toolTimeoutSec } : {}),
      ...(startupTimeoutSec !== undefined ? { startupTimeoutSec } : {}),
    };
  }
  return { mcpServers };
}

export function claudeMcpAllowedTools(config: McpConfig): string[] {
  const allowed: string[] = [];
  for (const [name, spec] of Object.entries(config.mcpServers)) {
    if (spec.allowedTools && spec.allowedTools.length > 0) {
      for (const tool of spec.allowedTools) {
        allowed.push(`mcp__${name}__${tool}`);
      }
    } else {
      allowed.push(`mcp__${name}`);
    }
  }
  return allowed;
}

export function claudeMcpDeniedTools(config: McpConfig): string[] {
  const denied: string[] = [];
  for (const [name, spec] of Object.entries(config.mcpServers)) {
    for (const tool of spec.deniedTools ?? []) {
      denied.push(`mcp__${name}__${tool}`);
    }
  }
  return denied;
}

function sanitizedStdioServers(config: McpConfig): Record<string, { command: string; args: string[]; env?: Record<string, string> }> {
  return Object.fromEntries(
    Object.entries(config.mcpServers).map(([name, spec]) => [
      name,
      {
        command: spec.command,
        args: spec.args,
        ...(spec.env ? { env: spec.env } : {}),
      },
    ]),
  );
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlKey(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : tomlString(name);
}

export function renderCodexMcpConfigToml(config: McpConfig): string {
  const lines = [
    'approval_policy = "never"',
    'web_search = "disabled"',
    "project_doc_max_bytes = 0",
    "",
  ];
  for (const [name, spec] of Object.entries(config.mcpServers)) {
    const key = tomlKey(name);
    lines.push(`[mcp_servers.${key}]`);
    lines.push(`command = ${tomlString(spec.command)}`);
    lines.push(`args = [${spec.args.map(tomlString).join(", ")}]`);
    lines.push("enabled = true");
    lines.push("required = true");
    lines.push('default_tools_approval_mode = "approve"');
    lines.push(`startup_timeout_sec = ${spec.startupTimeoutSec ?? DEFAULT_MCP_STARTUP_TIMEOUT_SEC}`);
    lines.push(`tool_timeout_sec = ${spec.toolTimeoutSec ?? DEFAULT_MCP_TOOL_TIMEOUT_SEC}`);
    if (spec.allowedTools && spec.allowedTools.length > 0) {
      lines.push(`enabled_tools = [${spec.allowedTools.map(tomlString).join(", ")}]`);
    }
    if (spec.deniedTools && spec.deniedTools.length > 0) {
      lines.push(`disabled_tools = [${spec.deniedTools.map(tomlString).join(", ")}]`);
    }
    if (spec.env && Object.keys(spec.env).length > 0) {
      lines.push("");
      lines.push(`[mcp_servers.${key}.env]`);
      for (const [envKey, envVal] of Object.entries(spec.env)) {
        lines.push(`${tomlKey(envKey)} = ${tomlString(envVal)}`);
      }
    }
    lines.push("");
  }
  return lines.join("\n");
}

function renderAntigravityGuardScript(config: McpConfig, mcpDirReal: string, brainDirReal: string): string {
  const policy = Object.fromEntries(
    Object.entries(config.mcpServers).map(([name, spec]) => [
      name,
      {
        allowed: spec.allowedTools ?? null,
        denied: spec.deniedTools ?? [],
      },
    ]),
  );
  return `#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";

const POLICY = ${JSON.stringify(policy)};
const MCP_DIR = ${JSON.stringify(mcpDirReal)};
const BRAIN_DIR = ${JSON.stringify(brainDirReal)};
const STEP_OUTPUT_SEGMENT = sep + ".system_generated" + sep + "steps" + sep;

let input = "";
for await (const chunk of process.stdin) input += chunk;

let payload = {};
try {
  payload = JSON.parse(input || "{}");
} catch {
  console.log(JSON.stringify({ decision: "deny", reason: "Malformed PreToolUse payload" }));
  process.exit(0);
}

const toolCall = payload.toolCall || {};
const name = typeof toolCall.name === "string" ? toolCall.name : "";
const args = toolCall.args && typeof toolCall.args === "object" ? toolCall.args : {};

if (name === "finish") {
  console.log(JSON.stringify({ decision: "allow" }));
  process.exit(0);
}

if (name === "call_mcp_tool") {
  const server = typeof args.ServerName === "string" ? args.ServerName : "";
  const tool = typeof args.ToolName === "string" ? args.ToolName : "";
  const rule = Object.hasOwn(POLICY, server) ? POLICY[server] : null;
  if (
    rule &&
    tool &&
    !rule.denied.includes(tool) &&
    (rule.allowed === null || rule.allowed.includes(tool))
  ) {
    console.log(JSON.stringify({ decision: "allow" }));
    process.exit(0);
  }
  console.log(JSON.stringify({ decision: "deny", reason: "MCP tool not allowed: " + server + "/" + tool }));
  process.exit(0);
}

if (name === "read_file" || name === "view_file") {
  const candidate = typeof args.Path === "string" ? args.Path : (typeof args.AbsolutePath === "string" ? args.AbsolutePath : "");
  if (candidate) {
    try {
      const real = realpathSync(resolve(candidate));
      for (const server of Object.keys(POLICY)) {
        const serverDir = MCP_DIR + sep + server;
        if (real === serverDir || real.startsWith(serverDir + sep)) {
          console.log(JSON.stringify({ decision: "allow" }));
          process.exit(0);
        }
      }
      if (real.startsWith(BRAIN_DIR + sep) && real.includes(STEP_OUTPUT_SEGMENT)) {
        console.log(JSON.stringify({ decision: "allow" }));
        process.exit(0);
      }
    } catch {
      // Unreadable or non-existent path stays denied.
    }
  }
}

console.log(JSON.stringify({ decision: "deny", reason: "Blocked by headless --allow mcp: " + name }));
`;
}

function renderAntigravityToolFreeGuardScript(): string {
  return `#!/usr/bin/env node
let input = "";
for await (const chunk of process.stdin) input += chunk;

let payload = {};
try {
  payload = JSON.parse(input || "{}");
} catch {
  console.log(JSON.stringify({ decision: "deny", reason: "Malformed PreToolUse payload" }));
  process.exit(0);
}

const toolCall = payload.toolCall || {};
const name = typeof toolCall.name === "string" ? toolCall.name : "";

if (name === "finish") {
  console.log(JSON.stringify({ decision: "allow" }));
  process.exit(0);
}

console.log(JSON.stringify({ decision: "deny", reason: "Blocked by headless --allow none: " + name }));
`;
}

function renderAntigravityReadOnlyGuardScript(
  allowedRoots: readonly string[],
  brainDirReal: string,
  workDirReal: string,
): string {
  return `#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";

const ALLOWED_ROOTS = ${JSON.stringify(allowedRoots)};
const BRAIN_DIR = ${JSON.stringify(brainDirReal)};
const WORK_DIR = ${JSON.stringify(workDirReal)};
const STEP_OUTPUT_SEGMENT = sep + ".system_generated" + sep + "steps" + sep;
const TOOL_PATH_KEYS = {
  read_file: ["Path", "AbsolutePath", "path"],
  view_file: ["AbsolutePath", "Path", "path"],
  list_dir: ["DirectoryPath", "Path", "path"],
  find_by_name: ["SearchDirectory", "DirectoryPath", "Path", "path"],
  grep_search: ["SearchPath", "SearchDirectory", "Path", "path"],
  view_file_outline: ["AbsolutePath", "Path", "path"],
  view_code_item: ["File", "AbsolutePath", "Path", "path"],
};
const NORMALIZED_PATH_KEYS = new Set([
  "path",
  "absolutepath",
  "directorypath",
  "searchdirectory",
  "searchpath",
  "file",
  "filepath",
  "targetfile",
  "targetdir",
  "root",
  "cwd",
  "dir",
  "directory",
]);

function normalizeKey(key) {
  return key.toLowerCase().replace(/_/g, "");
}

function isWithinRoot(real, root) {
  if (real === root) return true;
  const prefix = root.endsWith(sep) ? root : root + sep;
  return real.startsWith(prefix);
}

function isAllowedPath(candidate) {
  if (typeof candidate !== "string" || candidate.trim().length === 0) return false;
  try {
    const real = realpathSync(resolve(WORK_DIR, candidate));
    for (const root of ALLOWED_ROOTS) {
      if (isWithinRoot(real, root)) return true;
    }
    if (isWithinRoot(real, BRAIN_DIR) && real.includes(STEP_OUTPUT_SEGMENT)) {
      return true;
    }
  } catch {
    // Unreadable or non-existent path stays denied.
  }
  return false;
}

let input = "";
for await (const chunk of process.stdin) input += chunk;

let payload = {};
try {
  payload = JSON.parse(input || "{}");
} catch {
  console.log(JSON.stringify({ decision: "deny", reason: "Malformed PreToolUse payload" }));
  process.exit(0);
}

const toolCall = payload.toolCall || {};
const name = typeof toolCall.name === "string" ? toolCall.name : "";
const args = toolCall.args && typeof toolCall.args === "object" && !Array.isArray(toolCall.args) ? toolCall.args : {};

if (name === "finish") {
  console.log(JSON.stringify({ decision: "allow" }));
  process.exit(0);
}

if (Object.hasOwn(TOOL_PATH_KEYS, name)) {
  const expectedKeys = TOOL_PATH_KEYS[name];
  const presentKeys = Object.keys(args).filter((k) => args[k] !== undefined && args[k] !== null);
  const presentExpected = expectedKeys.filter((k) => Object.hasOwn(args, k) && args[k] !== undefined && args[k] !== null);
  const presentPathKeys = presentKeys.filter((k) => expectedKeys.includes(k) || NORMALIZED_PATH_KEYS.has(normalizeKey(k)));
  if (
    presentExpected.length > 0 &&
    presentPathKeys.every((k) => expectedKeys.includes(k)) &&
    presentPathKeys.every((k) => isAllowedPath(args[k]))
  ) {
    console.log(JSON.stringify({ decision: "allow" }));
    process.exit(0);
  }
}

console.log(JSON.stringify({ decision: "deny", reason: "Blocked by headless --allow read-only: " + name }));
`;
}

function toGlobRoot(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
}

function buildAntigravityReadOnlySettings(
  allowedRoots: readonly string[],
  brainDirReal: string,
): Record<string, unknown> {
  const allow: string[] = [];
  for (const root of allowedRoots) {
    const globRoot = toGlobRoot(root);
    const descendants = globRoot === "/" ? "/**" : `${globRoot}/**`;
    for (const tool of ANTIGRAVITY_READ_ONLY_TOOLS) {
      allow.push(`${tool}(${globRoot})`, `${tool}(${descendants})`);
    }
  }
  const brainGlob = toGlobRoot(brainDirReal);
  const stepPattern = `${brainGlob === "/" ? "" : brainGlob}/**/.system_generated/steps/**`;
  allow.push(`read_file(${stepPattern})`, `view_file(${stepPattern})`);
  const deny = ANTIGRAVITY_TOOL_FREE_DENIED_RULES.filter((rule) => !ANTIGRAVITY_READ_ONLY_TOOL_RULES.has(rule));
  return { permissions: { allow, deny } };
}

function buildAntigravityToolFreeSettings(): Record<string, unknown> {
  return { permissions: { allow: [], deny: [...ANTIGRAVITY_TOOL_FREE_DENIED_RULES] } };
}

function buildAntigravitySettings(
  config: McpConfig,
  mcpDirReal: string,
  brainDirReal: string,
): Record<string, unknown> {
  // MCP tools such as browser_navigate take URL arguments that trigger agy's execute_url/read_url
  // permission checks, and large MCP outputs are saved to ephemeral brain step files.
  // Built-in web/browser/host tools remain hard-denied below and by PreToolUse.
  const allow: string[] = [
    "execute_url(*)",
    "read_url(*)",
    `read_file(${brainDirReal}/**/.system_generated/steps/**)`,
  ];
  const deny: string[] = [...ANTIGRAVITY_DENIED_RULES];
  for (const [name, spec] of Object.entries(config.mcpServers)) {
    allow.push(`read_file(${mcpDirReal}/${name}/**)`);
    if (spec.allowedTools && spec.allowedTools.length > 0) {
      for (const tool of spec.allowedTools) {
        allow.push(`mcp(${name}/${tool})`);
      }
    } else {
      allow.push(`mcp(${name}/*)`);
    }
    for (const tool of spec.deniedTools ?? []) {
      deny.push(`mcp(${name}/${tool})`);
    }
  }
  return { permissions: { allow, deny } };
}

function nonEmptyPath(value: string | undefined): string | undefined {
  return value?.trim() ? value : undefined;
}

function canonicalProspectivePath(path: string): string {
  let existingPath = resolve(path);
  const missingSegments: string[] = [];
  while (!existsSync(existingPath)) {
    missingSegments.unshift(basename(existingPath));
    const parent = dirname(existingPath);
    if (parent === existingPath) break;
    existingPath = parent;
  }
  try {
    return resolve(realpathSync(existingPath), ...missingSegments);
  } catch {
    return resolve(existingPath, ...missingSegments);
  }
}

function copyAllowlistedFiles(source: string, target: string, names: readonly string[]): void {
  mkdirSync(target, { recursive: true, mode: 0o700 });
  if (!existsSync(source)) return;
  for (const name of names) {
    const src = join(source, name);
    if (!existsSync(src)) continue;
    const dst = join(target, name);
    copyFileSync(src, dst);
    chmodSync(dst, 0o600);
  }
}

function linkSessionState(realAppDir: string, overlayAppDir: string): void {
  for (const dir of ANTIGRAVITY_SESSION_STATE_DIRS) {
    const src = join(realAppDir, dir);
    mkdirSync(src, { recursive: true, mode: 0o700 });
    symlinkSync(src, join(overlayAppDir, dir), process.platform === "win32" ? "junction" : "dir");
  }
  for (const file of ANTIGRAVITY_SESSION_STATE_FILES) {
    const src = join(realAppDir, file);
    if (!existsSync(src)) continue;
    try {
      symlinkSync(src, join(overlayAppDir, file));
    } catch {
      // Best effort on platforms without file symlink privileges.
    }
  }
}

function formatHookCommand(executable: string, scriptPath: string): string {
  if (process.platform === "win32") {
    return `${JSON.stringify(executable)} ${JSON.stringify(scriptPath)}`;
  }
  return `${quoteArg(executable)} ${quoteArg(scriptPath)}`;
}

function prepareAntigravityOverlay(
  root: string,
  env: Env,
  cwd: string | undefined,
  mode: {
    hookName?: string;
    guardFilename?: string;
    mcpServers: Record<string, unknown>;
    buildGuard?: (paths: { mcpDirReal: string; brainDirReal: string }) => string;
    buildSettings: (paths: { mcpDirReal: string; brainDirReal: string }) => Record<string, unknown>;
  },
  cleanup: () => void,
  options: AntigravityOverlayOptions = {},
): PreparedMcpRuntime {
  const baseDir = cwd ?? process.cwd();
  const configuredAppDir = nonEmptyPath(env.ANTIGRAVITY_HOME) ?? nonEmptyPath(env.AGY_HOME);
  const realHome = env.HOME ? resolve(baseDir, env.HOME) : undefined;
  const realAppDir = configuredAppDir
    ? resolve(baseDir, configuredAppDir)
    : realHome
      ? join(realHome, ".gemini", "antigravity-cli")
      : undefined;

  const overlayHome = join(root, "home");
  const overlayGemini = join(overlayHome, ".gemini");
  const overlayConfig = join(overlayGemini, "config");
  const overlayAppDir = configuredAppDir
    ? join(root, "antigravity-profile")
    : join(overlayGemini, "antigravity-cli");
  const overlayMcpDir = join(overlayAppDir, "mcp");

  mkdirSync(overlayConfig, { recursive: true, mode: 0o700 });
  mkdirSync(overlayAppDir, { recursive: true, mode: 0o700 });
  if (realAppDir && existsSync(realAppDir)) {
    // Copy only minimal auth/installation files; keep personal conversations, media, worktrees, settings, and MCPs out.
    copyAllowlistedFiles(realAppDir, overlayAppDir, ANTIGRAVITY_OVERLAY_AUTH_FILES);
  }
  if (options.sessionState === "preserve" && realAppDir && existsSync(realAppDir)) {
    linkSessionState(realAppDir, overlayAppDir);
  } else {
    for (const ephemeralDir of ["brain", "cache"]) {
      mkdirSync(join(overlayAppDir, ephemeralDir), { recursive: true, mode: 0o700 });
    }
  }
  mkdirSync(overlayMcpDir, { recursive: true, mode: 0o700 });
  const mcpDirReal = realpathSync(overlayMcpDir);
  const brainDirReal = realpathSync(join(overlayAppDir, "brain"));

  writeFileSync(
    join(overlayConfig, "mcp_config.json"),
    `${JSON.stringify({ mcpServers: mode.mcpServers }, null, 2)}\n`,
    { mode: 0o600 },
  );

  if (mode.buildGuard && mode.hookName && mode.guardFilename) {
    const guardScript = join(root, mode.guardFilename);
    writeFileSync(guardScript, mode.buildGuard({ mcpDirReal, brainDirReal }), { mode: 0o700 });
    chmodSync(guardScript, 0o700);
    const hooks = {
      [mode.hookName]: {
        PreToolUse: [
          {
            matcher: ".*",
            hooks: [
              {
                type: "command",
                command: formatHookCommand(process.execPath, guardScript),
                timeout: 10,
              },
            ],
          },
        ],
      },
    };
    writeFileSync(join(overlayConfig, "hooks.json"), `${JSON.stringify(hooks, null, 2)}\n`, { mode: 0o600 });
  } else {
    writeFileSync(join(overlayConfig, "hooks.json"), "{}\n", { mode: 0o600 });
  }

  const usageCapture =
    options.captureUsage && process.platform !== "win32"
      ? setupAntigravityStatusLineCapture(root, env)
      : undefined;
  const baseSettings = mode.buildSettings({ mcpDirReal, brainDirReal });
  const settings = usageCapture ? { ...baseSettings, statusLine: usageCapture.statusLine } : baseSettings;
  const settingsJson = `${JSON.stringify(settings, null, 2)}\n`;
  const settingsPath = join(root, "settings.json");
  writeFileSync(settingsPath, settingsJson, { mode: 0o600 });
  writeFileSync(join(overlayAppDir, "settings.json"), settingsJson, { mode: 0o600 });

  return {
    patch: { antigravitySettingsFile: settingsPath },
    commandEnv: {
      HOME: overlayHome,
      ...(env.ANTIGRAVITY_HOME !== undefined ? { ANTIGRAVITY_HOME: overlayAppDir } : {}),
      ...(env.AGY_HOME !== undefined ? { AGY_HOME: overlayAppDir } : {}),
      ...(usageCapture ? usageCapture.commandEnv : {}),
    },
    ...(usageCapture ? { readUsageTrace: usageCapture.read } : {}),
    cleanup,
  };
}

export function prepareAntigravityReadOnlyRuntime(
  env: Env,
  cwd?: string,
  addDirs?: readonly string[],
  options: AntigravityOverlayOptions = {},
): PreparedMcpRuntime {
  const root = mkdtempSync(join(tmpdir(), "headless-readonly-antigravity-"));
  const cleanup = (): void => {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // Cleanup failure must not mask the agent's result.
    }
  };
  try {
    const baseDir = cwd ?? process.cwd();
    const resolveReal = (dir: string): string => canonicalProspectivePath(resolve(baseDir, dir));
    const workDirReal = resolveReal(baseDir);
    const allowedRoots = Array.from(new Set([workDirReal, ...(addDirs ?? []).map(resolveReal)]));
    return prepareAntigravityOverlay(
      root,
      env,
      cwd,
      {
        hookName: "headless-read-only",
        guardFilename: "read-only-guard.mjs",
        mcpServers: {},
        buildGuard: ({ brainDirReal }) =>
          renderAntigravityReadOnlyGuardScript(allowedRoots, brainDirReal, workDirReal),
        buildSettings: ({ brainDirReal }) => buildAntigravityReadOnlySettings(allowedRoots, brainDirReal),
      },
      cleanup,
      options,
    );
  } catch (error) {
    cleanup();
    throw error;
  }
}

export function prepareAntigravityIsolatedRuntime(
  env: Env,
  cwd?: string,
  options: Pick<AntigravityOverlayOptions, "captureUsage"> = {},
): PreparedMcpRuntime {
  const root = mkdtempSync(join(tmpdir(), "headless-isolated-antigravity-"));
  const cleanup = (): void => {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // Cleanup failure must not mask the agent's result.
    }
  };
  try {
    return prepareAntigravityOverlay(
      root,
      env,
      cwd,
      {
        mcpServers: {},
        buildSettings: () => ({}),
      },
      cleanup,
      { captureUsage: options.captureUsage, sessionState: "ephemeral" },
    );
  } catch (error) {
    cleanup();
    throw error;
  }
}

export function prepareCodexIsolatedRuntime(env: Env, cwd?: string): PreparedMcpRuntime {
  const root = mkdtempSync(join(tmpdir(), "headless-isolated-codex-"));
  const cleanup = (): void => {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // Cleanup failure must not mask the agent's result.
    }
  };
  try {
    const codexHome = join(root, "codex-home");
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    const baseDir = cwd ?? process.cwd();
    const realCodexHome = nonEmptyPath(env.CODEX_HOME)
      ? resolve(baseDir, env.CODEX_HOME!)
      : env.HOME
        ? resolve(baseDir, env.HOME, ".codex")
        : undefined;
    if (realCodexHome && existsSync(realCodexHome)) {
      copyAllowlistedFiles(realCodexHome, codexHome, ["auth.json", "credentials.json"]);
    }
    writeFileSync(join(codexHome, "config.toml"), "", { mode: 0o600 });
    return {
      patch: {},
      commandEnv: { CODEX_HOME: codexHome },
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

export function prepareAntigravityToolFreeRuntime(
  env: Env,
  cwd?: string,
  options: Pick<AntigravityOverlayOptions, "captureUsage"> = {},
): PreparedMcpRuntime {
  const root = mkdtempSync(join(tmpdir(), "headless-none-antigravity-"));
  const cleanup = (): void => {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // Cleanup failure must not mask the agent's result.
    }
  };
  try {
    return prepareAntigravityOverlay(
      root,
      env,
      cwd,
      {
        hookName: "headless-tool-free",
        guardFilename: "none-guard.mjs",
        mcpServers: {},
        buildGuard: () => renderAntigravityToolFreeGuardScript(),
        buildSettings: () => buildAntigravityToolFreeSettings(),
      },
      cleanup,
      { captureUsage: options.captureUsage, sessionState: "ephemeral" },
    );
  } catch (error) {
    cleanup();
    throw error;
  }
}

export function prepareMcpRuntime(
  agent: AgentName,
  config: McpConfig,
  env: Env,
  cwd?: string,
  options: Pick<AntigravityOverlayOptions, "captureUsage"> = {},
): PreparedMcpRuntime {
  const root = mkdtempSync(join(tmpdir(), `headless-mcp-${agent}-`));
  const cleanup = (): void => {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // Cleanup failure must not mask the agent's result.
    }
  };

  try {
    if (agent === "claude") {
      const mcpFile = join(root, "mcp.json");
      writeFileSync(mcpFile, `${JSON.stringify({ mcpServers: sanitizedStdioServers(config) }, null, 2)}\n`, {
        mode: 0o600,
      });
      const maxToolSec = Math.max(
        ...Object.values(config.mcpServers).map((spec) => spec.toolTimeoutSec ?? DEFAULT_MCP_TOOL_TIMEOUT_SEC),
      );
      const maxStartupSec = Math.max(
        ...Object.values(config.mcpServers).map((spec) => spec.startupTimeoutSec ?? DEFAULT_MCP_STARTUP_TIMEOUT_SEC),
      );
      return {
        patch: { claudeMcpConfigFile: mcpFile },
        commandEnv: {
          MCP_TOOL_TIMEOUT: String(maxToolSec * 1000),
          MCP_TIMEOUT: String(maxStartupSec * 1000),
        },
        cleanup,
      };
    }

    if (agent === "codex") {
      const codexHome = join(root, "codex-home");
      mkdirSync(codexHome, { recursive: true, mode: 0o700 });
      const baseDir = cwd ?? process.cwd();
      const realCodexHome = nonEmptyPath(env.CODEX_HOME)
        ? resolve(baseDir, env.CODEX_HOME!)
        : env.HOME
          ? resolve(baseDir, env.HOME, ".codex")
          : undefined;
      if (realCodexHome && existsSync(realCodexHome)) {
        for (const authFile of ["auth.json", "credentials.json"]) {
          const src = join(realCodexHome, authFile);
          if (existsSync(src)) {
            symlinkSync(src, join(codexHome, authFile));
          }
        }
      }
      writeFileSync(join(codexHome, "config.toml"), renderCodexMcpConfigToml(config), { mode: 0o600 });
      return {
        patch: {},
        commandEnv: { CODEX_HOME: codexHome },
        cleanup,
      };
    }

    if (agent === "antigravity") {
      return prepareAntigravityOverlay(
        root,
        env,
        cwd,
        {
          hookName: "headless-mcp-only",
          guardFilename: "mcp-guard.mjs",
          mcpServers: sanitizedStdioServers(config),
          buildGuard: ({ mcpDirReal, brainDirReal }) => renderAntigravityGuardScript(config, mcpDirReal, brainDirReal),
          buildSettings: ({ mcpDirReal, brainDirReal }) => buildAntigravitySettings(config, mcpDirReal, brainDirReal),
        },
        cleanup,
        { captureUsage: options.captureUsage, sessionState: "ephemeral" },
      );
    }

    throw new McpConfigError(`--allow mcp is not supported by ${agent}`);
  } catch (error) {
    cleanup();
    throw error;
  }
}
