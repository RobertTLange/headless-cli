import { splitCommandLine } from "./shell.js";
import type { BuiltCommand, Env } from "./types.js";

export const EXEC_WRAPPER_ENV = "HEADLESS_EXEC_WRAPPER";

export type ExecWrapperSource = "flag" | "env";

export interface ExecWrapperCommand {
  command: string;
  args: string[];
  raw: string;
  source: ExecWrapperSource;
}

export function parseExecWrapper(value: string, source: ExecWrapperSource = "flag"): ExecWrapperCommand {
  const label = source === "flag" ? "--exec-wrapper" : EXEC_WRAPPER_ENV;
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${label} cannot be empty`);
  }
  const parts = splitCommandLine(trimmed, label);
  if (parts.length === 0 || !parts[0]) {
    throw new Error(`${label} cannot be empty`);
  }
  return {
    command: parts[0],
    args: parts.slice(1),
    raw: trimmed,
    source,
  };
}

export function resolveExecWrapper(explicit: string | undefined, env: Env): ExecWrapperCommand | undefined {
  if (explicit !== undefined) {
    return parseExecWrapper(explicit, "flag");
  }
  const fromEnv = env[EXEC_WRAPPER_ENV];
  if (fromEnv === undefined || !fromEnv.trim()) {
    return undefined;
  }
  return parseExecWrapper(fromEnv, "env");
}

export function wrapCommandWithExecWrapper(
  command: BuiltCommand,
  wrapper: ExecWrapperCommand | undefined,
): BuiltCommand {
  if (!wrapper) {
    return command;
  }
  return {
    ...command,
    command: wrapper.command,
    args: [...wrapper.args, command.command, ...command.args],
  };
}
