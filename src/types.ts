import type { McpConfig, McpRuntimePatch } from "./mcp.js";

export type AgentName = "acp" | "antigravity" | "claude" | "codex" | "cursor" | "gemini" | "opencode" | "pi" | "sakana";

export type PromptFileMode = "argument" | "stdin";

export type AllowMode = "none" | "mcp" | "read-only" | "yolo";

export const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export function isReasoningEffort(value: string): value is ReasoningEffort {
  return (REASONING_EFFORTS as readonly string[]).includes(value);
}

export type Env = Record<string, string | undefined>;

export type BillingMode = "auto" | "subscription" | "api";

export interface BuildOptions {
  prompt: string;
  promptFile?: string;
  workDir?: string;
  // Additional readable directories forwarded natively (`--add-dir` / `--include-directories`).
  addDirs?: string[];
  // Run with an ephemeral isolated profile (no user rules, skills, MCPs, or shared server).
  isolated?: boolean;
  model?: string;
  profile?: string;
  allow?: AllowMode;
  // MCP config file for `--allow mcp`; resolved to an absolute path by the CLI.
  mcpConfigFile?: string;
  // Pre-validated MCP configuration for `--allow mcp`.
  mcpConfig?: McpConfig;
  // Runtime-prepared isolated config paths for `--allow mcp`.
  mcpRuntime?: McpRuntimePatch;
  // Optional system instructions (native `--system-prompt` on Claude, prepended elsewhere).
  systemPrompt?: string;
  // Optional turn cap (native `--max-turns` on Claude).
  maxTurns?: number;
  // JSON Schema file for the final message; resolved to an absolute path by the CLI.
  outputSchemaFile?: string;
  // Pre-validated compact JSON Schema text (avoids double-reading the file for Claude).
  outputSchemaJson?: string;
  fast?: boolean;
  reasoningEffort?: ReasoningEffort;
  timeoutSeconds?: number;
  sessionAlias?: string;
  sessionId?: string;
  sessionMode?: "new" | "resume";
  // Unique non-prompt identity used by `--tmux --wait` to locate this run's
  // native transcript without injecting a marker into the executed prompt.
  // Only one is set per launch, matching the agent's wait-resolution tier.
  sessionTitle?: string; // opencode `--title`
  sessionDir?: string; // pi `--session-dir`
  // Resolved OpenCode major CLI version (1 or 2); auto-detected when omitted.
  opencodeVersion?: 1 | 2;
  // Resolved OpenCode CLI version capabilities (minor/patch-aware); auto-detected when omitted.
  opencodeVersionInfo?: {
    major: 1 | 2;
    supportsArchived: boolean;
  };
}

// How `--tmux --wait` identifies the native transcript for a given harness
// without polluting the prompt. See waitTierForAgent in agents.ts.
//  pin   — caller assigns a resolvable new-session id (claude/gemini --session-id)
//  mint  — round-trip to mint a resumable id, then pin it (cursor create-chat)
//  tag   — unique metadata resolvable later (opencode --title)
//  dir   — unique per-run session directory (pi --session-dir)
//  claim — no caller-assignable id; claim the new transcript under a launch lock (antigravity/codex)
//  unsupported — no reliable native transcript resolution yet
export type WaitTier = "pin" | "mint" | "tag" | "dir" | "claim" | "unsupported";

export interface BuiltCommand {
  command: string;
  args: string[];
  env?: Env;
  stdinFile?: string;
  stdinText?: string;
}

export interface AgentConfig {
  name: AgentName;
  promptFileMode: PromptFileMode;
  configRelDir: string;
  workspaceConfigRelDir: string;
  seedPaths: string[];
  // Optional allowlists for directory seed paths used by Docker. These keep
  // provider caches and conversation history out of the container seed.
  dockerSeedFiles?: Record<string, string[]>;
}

export interface AgentHarness extends AgentConfig {
  buildCommand(options: BuildOptions, env: Env): BuiltCommand;
  buildInteractiveCommand(options: BuildOptions, env: Env): BuiltCommand;
}
