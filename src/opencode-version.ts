import { execFileSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";

import type { Env, ReasoningEffort } from "./types.js";

export type OpencodeMajorVersion = 1 | 2;

export const OPENCODE_VERSION_ENV = "HEADLESS_OPENCODE_VERSION";

const urlTokenPattern = /\bhttps?:\/\/\S+/gi;
const semverPattern = /\bv?(\d+)\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/;
const versionProbeTimeoutMs = 3_000;
const versionCache = new Map<string, OpencodeMajorVersion>();

export function parseConfiguredOpencodeVersion(value: string | undefined): OpencodeMajorVersion | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "1" || normalized === "v1" || /^v?1(?:\.\d+)*$/.test(normalized)) {
    return 1;
  }
  if (normalized === "2" || normalized === "v2" || /^v?2(?:\.\d+)*$/.test(normalized)) {
    return 2;
  }
  throw new Error(`${OPENCODE_VERSION_ENV} must be 1 or 2`);
}

export function parseOpencodeMajorVersion(output: string): OpencodeMajorVersion | undefined {
  let detected: OpencodeMajorVersion | undefined;
  for (const line of output.split(/\r?\n/)) {
    const cleaned = line.replace(urlTokenPattern, " ").trim();
    if (!cleaned) continue;
    const match = semverPattern.exec(cleaned);
    if (!match) continue;
    const major = Number.parseInt(match[1] ?? "", 10);
    if (!Number.isFinite(major)) continue;
    detected = major >= 2 ? 2 : 1;
  }
  return detected;
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function resolveExecutable(command: string, env: Env): string | undefined {
  if (command.includes("/") || command.includes("\\")) {
    return isExecutableFile(command) ? command : undefined;
  }
  const extensions = process.platform === "win32" ? (env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";") : [""];
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of extensions) {
      const candidate = join(dir, `${command}${ext}`);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

export function detectOpencodeMajorVersion(
  binary: string,
  env: Env = process.env,
  options: { probeBinary?: boolean } = {},
): OpencodeMajorVersion {
  const configured = parseConfiguredOpencodeVersion(env[OPENCODE_VERSION_ENV]);
  if (configured !== undefined) {
    return configured;
  }
  if (options.probeBinary === false) {
    return 1;
  }
  const resolved = resolveExecutable(binary, env);
  if (!resolved) {
    return 1;
  }
  let cacheKey: string | undefined;
  try {
    const stat = statSync(resolved);
    cacheKey = `${resolved}\0${stat.mtimeMs}\0${stat.size}`;
    const cached = versionCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
  } catch {
    // Proceed without cache if stat fails.
  }

  try {
    const output = execFileSync(resolved, ["--version"], {
      env: env as NodeJS.ProcessEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: versionProbeTimeoutMs,
      windowsHide: true,
    });
    const major = parseOpencodeMajorVersion(output) ?? 1;
    if (cacheKey) {
      versionCache.set(cacheKey, major);
    }
    return major;
  } catch {
    return 1;
  }
}

export function formatOpencodeModel(
  model: string,
  reasoningEffort: ReasoningEffort | undefined,
  major: OpencodeMajorVersion,
): { model: string; variant?: ReasoningEffort } {
  if (major === 2) {
    if (reasoningEffort && !model.includes("#")) {
      return { model: `${model}#${reasoningEffort}` };
    }
    return { model };
  }
  return { model, variant: reasoningEffort };
}
