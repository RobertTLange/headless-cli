import type { BuiltCommand } from "./types.js";

const safeShellToken = /^[A-Za-z0-9_./:=@%+-]+$/;

export function splitCommandLine(value: string, label = "command"): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  let escaping = false;

  for (const char of value) {
    if (escaping) {
      current += char;
      escaping = false;
      continue;
    }
    if (char === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if ((char === '"' || char === "'") && (!quote || quote === char)) {
      quote = quote ? undefined : char;
      continue;
    }
    if (/\s/.test(char) && !quote) {
      if (current) {
        parts.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (escaping) current += "\\";
  if (quote) throw new Error(`unterminated quote in ${label}: ${value}`);
  if (current) parts.push(current);
  return parts;
}

export function quoteArg(value: string): string {
  if (value === "") {
    return "''";
  }
  if (safeShellToken.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function quoteCommand(command: BuiltCommand): string {
  const envParts = Object.entries(command.env ?? {})
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${quoteArg(value)}`);
  const parts = [...envParts, ...[command.command, ...command.args].map(quoteArg)];
  if (command.stdinText !== undefined) {
    return ["printf", "%s", quoteArg(command.stdinText), "|", ...parts].join(" ");
  }
  if (command.stdinFile) {
    parts.push("<", quoteArg(command.stdinFile));
  }
  return parts.join(" ");
}
