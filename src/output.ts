import type { AgentName } from "./types.js";

type JsonRecord = Record<string, unknown>;

const textItemTypes = new Set(["text", "input_text", "output_text"]);
const skippedItemTypes = new Set([
  "thinking",
  "reasoning",
  "redacted_thinking",
  "tool_use",
  "tool_result",
  "toolcall",
  "function_call",
  "function_call_output",
]);
const antigravityTraceTypes = new Set([
  "assistant response",
  "conversation history",
  "headless.antigravity.usage",
  "planner response",
  "session meta",
  "system message",
  "user input",
]);
const antigravityStreamEvents = new Set(["init", "step_update", "result", "error"]);
const antigravityErrorStatuses = new Set(["ERROR", "FAILED", "CANCELLED", "CANCELED"]);

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function normalizeType(value: unknown): string {
  return asString(value).trim().toLowerCase().replace(/_/g, " ");
}

function normalizeRole(value: unknown): string {
  const role = asString(value).trim().toLowerCase();
  if (role === "model" || role === "gemini") return "assistant";
  return role;
}

function parseJsonValues(stdout: string): unknown[] {
  const values: unknown[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      values.push(JSON.parse(trimmed) as unknown);
    } catch {
      // Agent CLIs sometimes emit warnings before JSON. Ignore non-JSON lines.
    }
  }
  if (values.length > 0) return values;

  try {
    const parsed = JSON.parse(stdout) as unknown;
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

function extractText(value: unknown): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item) => extractText(item));
  }

  const record = asRecord(value);
  if (Object.keys(record).length === 0) return [];

  const itemType = asString(record.type).trim().toLowerCase();
  if (skippedItemTypes.has(itemType)) return [];

  if (textItemTypes.has(itemType)) {
    return extractText(record.text);
  }

  const directText = asString(record.text).trim();
  if (directText) return [directText];

  const parts = extractText(record.parts);
  if (parts.length > 0) return parts;

  const content = extractText(record.content);
  if (content.length > 0) return content;

  const nestedMessage = extractText(asRecord(record.message).content);
  if (nestedMessage.length > 0) return nestedMessage;

  return [];
}

function joinText(value: unknown): string {
  return extractText(value).join("\n").trim();
}

function roleFromRecord(record: JsonRecord): string {
  const directRole = normalizeRole(record.role);
  if (directRole) return directRole;
  const messageRole = normalizeRole(asRecord(record.message).role);
  if (messageRole) return messageRole;
  const type = asString(record.type).trim().toLowerCase();
  if (type === "assistant" || type === "model" || type === "gemini") return "assistant";
  return "";
}

function candidateFromRecord(record: JsonRecord, agent: AgentName): string {
  const rowType = asString(record.type).trim().toLowerCase();
  const payload = asRecord(record.payload);
  if (rowType === "response_item" && Object.keys(payload).length > 0) {
    return candidateFromRecord(payload, agent);
  }

  const item = asRecord(record.item);
  if (rowType.startsWith("item.") && Object.keys(item).length > 0) {
    return candidateFromRecord(item, agent);
  }

  if ((agent === "codex" || agent === "sakana") && rowType === "agent_message") {
    const text = asString(record.text).trim();
    if (text) return text;
  }

  if (agent === "opencode" && rowType === "text") {
    const text = joinText(record.part || record.text);
    if (text) return text;
  }

  if (agent === "antigravity" && (rowType === "planner_response" || rowType === "assistant_response")) {
    const status = asString(record.status).trim().toLowerCase();
    if (!status || status === "done" || status === "completed") {
      const text = joinText(record.content || record.text || record.message);
      if (text) return text;
    }
  }

  if (agent === "antigravity" && asString(record.event).trim().toLowerCase() === "result") {
    const result = asRecord(record.result);
    const status = asString(result.status).trim().toUpperCase();
    if (!antigravityErrorStatuses.has(status)) {
      if (result.structured_output !== undefined && result.structured_output !== null) {
        return JSON.stringify(result.structured_output);
      }
      const text = joinText(result.response || result.content || result.text);
      if (text) return text;
    }
  }

  const message = asRecord(record.message);
  if (Object.keys(message).length > 0) {
    const messageRole = roleFromRecord(message) || roleFromRecord(record);
    if (messageRole === "assistant") {
      return joinText(message.content || message.parts || message.text || message);
    }
  }

  const role = roleFromRecord(record);
  const payloadType = asString(record.type).trim().toLowerCase();
  if (role === "assistant" && !skippedItemTypes.has(payloadType)) {
    const contentText = joinText(record.content || record.parts || record.text);
    if (contentText) return contentText;
  }

  if (agent === "gemini" && (payloadType === "model" || payloadType === "gemini")) {
    const contentText = joinText(record.content || record.parts || record.text);
    if (contentText) return contentText;
  }

  if (agent === "codex" && role === "assistant" && payloadType === "message") {
    const contentText = joinText(record.content);
    if (contentText) return contentText;
  }

  // With an output schema Claude reports the validated value here; its `result` text is only a copy that may be absent.
  if (
    agent === "claude" &&
    rowType === "result" &&
    !record.is_error &&
    record.structured_output !== undefined &&
    record.structured_output !== null
  ) {
    return JSON.stringify(record.structured_output);
  }
  if (agent === "claude" && isClaudeResultError(record)) {
    return "";
  }

  for (const field of ["result", "response", "final_message", "finalMessage", "final_answer", "finalAnswer", "output"]) {
    const text = asString(record[field]).trim();
    if (
      text &&
      (role === "assistant" ||
        rowType === "result" ||
        rowType === "final" ||
        rowType === "assistant" ||
        (agent === "gemini" && field === "response"))
    ) {
      return text;
    }
  }

  return "";
}

function collectCandidates(value: unknown, agent: AgentName): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => collectCandidates(item, agent));
  }

  const record = asRecord(value);
  if (Object.keys(record).length === 0) return [];

  const candidates: string[] = [];
  const candidate = candidateFromRecord(record, agent);
  if (candidate) candidates.push(candidate);

  const response = asRecord(record.response);
  const candidatesArray = asArray(response.candidates);
  for (const geminiCandidate of candidatesArray) {
    const contentText = joinText(asRecord(geminiCandidate).content);
    if (contentText) candidates.push(contentText);
  }

  const messages = asArray(record.messages);
  if (messages.length > 0) {
    candidates.push(...messages.flatMap((message) => collectCandidates(message, agent)));
  }

  return candidates;
}

function isAntigravityStreamEvent(record: JsonRecord): boolean {
  const event = asString(record.event).trim().toLowerCase();
  if (!antigravityStreamEvents.has(event)) return false;
  return (
    Object.hasOwn(record, event) ||
    Object.hasOwn(record, "conversation_id") ||
    Object.hasOwn(record, "error")
  );
}

function isAntigravityTraceValue(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(isAntigravityTraceValue);
  }

  const record = asRecord(value);
  if (Object.keys(record).length === 0) return false;

  return (
    antigravityTraceTypes.has(normalizeType(record.type)) ||
    isAntigravityStreamEvent(record) ||
    Object.hasOwn(record, "step_index") ||
    Object.hasOwn(record, "created_at")
  );
}

export function isAntigravityStructuredOutput(line: string): boolean {
  try {
    const value = JSON.parse(line) as unknown;
    return collectCandidates(value, "antigravity").length > 0 || isAntigravityTraceValue(value);
  } catch {
    return false;
  }
}

function flattenRecords(value: unknown): JsonRecord[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => flattenRecords(item));
  }
  const record = asRecord(value);
  return Object.keys(record).length > 0 ? [record] : [];
}

function formatErrorRecord(record: JsonRecord): string {
  const error = asRecord(record.error);
  const source = Object.keys(error).length > 0 ? error : record;
  const sourceType = asString(source.type).trim();
  const name =
    asString(source.name).trim() ||
    (sourceType && sourceType !== "unknown" ? sourceType : "") ||
    asString(record.type).trim();
  const data = asRecord(source.data);
  const message =
    asString(source.message).trim() ||
    asString(data.message).trim() ||
    asString(record.message).trim() ||
    asString(record.text).trim() ||
    asString(record.error).trim() ||
    asString(record.error_code).trim();

  if (name && message) return `${name}: ${message}`;
  return message || name;
}

function isClaudeResultError(record: JsonRecord): boolean {
  return asString(record.type).trim().toLowerCase() === "result" && record.is_error === true;
}

function hasClaudeErrorResult(values: unknown[]): boolean {
  const resultRecords = values
    .flatMap(flattenRecords)
    .filter((record) => asString(record.type).trim().toLowerCase() === "result");
  return resultRecords.at(-1)?.is_error === true;
}

function isSakanaTurnFailureType(rowType: string): boolean {
  return rowType === "turn.failed" || rowType === "turn_failed";
}

function hasSakanaTerminalError(values: unknown[]): boolean {
  const records = values.flatMap(flattenRecords);
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (!record) continue;
    const rowType = asString(record.type).trim().toLowerCase();
    if (
      rowType === "token_usage" ||
      rowType === "middleware" ||
      rowType === "compaction" ||
      rowType === "queue" ||
      rowType === "accepted"
    ) {
      continue;
    }
    return isSakanaTurnFailureType(rowType);
  }
  return false;
}

export function isTerminalAgentError(agent: AgentName, stdout: string): boolean {
  const values = parseJsonValues(stdout);
  if (agent === "claude") return hasClaudeErrorResult(values);
  if (agent === "sakana") return hasSakanaTerminalError(values);
  return false;
}

function extractAntigravityRecordError(record: JsonRecord): string {
  const event = asString(record.event).trim().toLowerCase();
  if (event === "error") {
    const detail = asString(record.error).trim() || formatErrorRecord(record);
    return detail || "error";
  }
  if (event === "result") {
    const result = asRecord(record.result);
    const status = asString(result.status).trim().toUpperCase();
    const resultErrorText = asString(result.error).trim();
    const resultErrorObj = asRecord(result.error);
    if (antigravityErrorStatuses.has(status) || resultErrorText || Object.keys(resultErrorObj).length > 0) {
      return (
        resultErrorText ||
        (Object.keys(resultErrorObj).length > 0 ? formatErrorRecord({ error: resultErrorObj }) : "") ||
        asString(result.message).trim() ||
        status.toLowerCase()
      );
    }
  }
  return "";
}

export function extractAgentError(agent: AgentName, stdout: string): string {
  const records = parseJsonValues(stdout).flatMap(flattenRecords);
  for (const record of records) {
    if (agent === "antigravity") {
      const agyError = extractAntigravityRecordError(record);
      if (agyError) return `${agent} error: ${agyError}`;
    }

    if (agent === "claude" && isClaudeResultError(record)) {
      const errors = asArray(record.errors)
        .map((item) => asString(item).trim())
        .filter(Boolean)
        .join("; ");
      const detail = errors || asString(record.result).trim() || asString(record.subtype).trim();
      if (detail) return `${agent} error: ${detail}`;
      continue;
    }

    const rowType = asString(record.type).trim().toLowerCase();
    if (agent === "opencode" && rowType === "retry") {
      continue;
    }
    if (rowType !== "error" && !isSakanaTurnFailureType(rowType) && Object.keys(asRecord(record.error)).length === 0) {
      continue;
    }

    const error = formatErrorRecord(record);
    if (error) return `${agent} error: ${error}`;
  }
  return "";
}

function extractGeminiDeltaMessage(values: unknown[]): string {
  let current = "";
  let latest = "";

  for (const record of values.flatMap(flattenRecords)) {
    if (roleFromRecord(record) !== "assistant" || !record.delta) {
      continue;
    }

    const text = candidateFromRecord(record, "gemini");
    if (!text) continue;
    current += text;
    latest = current;
  }

  return latest.trim();
}

function extractAntigravityFinalMessage(stdout: string): string {
  let latest = "";
  let latestIsNativeResponse = false;
  let sawNativeTrace = false;
  let plainLines: string[] = [];
  const finishPlainResponse = () => {
    const response = plainLines.join("\n").trim();
    if (response) {
      latest = response;
      latestIsNativeResponse = false;
    }
    plainLines = [];
  };

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (plainLines.length > 0) plainLines.push("");
      continue;
    }

    let value: unknown;
    try {
      value = JSON.parse(trimmed) as unknown;
    } catch {
      plainLines.push(line);
      continue;
    }

    const candidates = collectCandidates(value, "antigravity");
    if (candidates.length > 0) {
      plainLines = [];
      latest = candidates.at(-1)?.trim() ?? latest;
      latestIsNativeResponse = true;
      sawNativeTrace = true;
      continue;
    }
    if (isAntigravityTraceValue(value)) {
      if (sawNativeTrace) {
        finishPlainResponse();
      } else {
        plainLines = [];
        if (!latestIsNativeResponse) latest = "";
      }
      sawNativeTrace = true;
      continue;
    }
    plainLines.push(line);
  }

  finishPlainResponse();
  return latest;
}

function stripSakanaPragmasOutsideFences(text: string): string {
  const chunks: string[] = [];
  let pos = 0;
  let endOffset = -1;
  while (pos < text.length) {
    const start = text.indexOf("<!--", pos);
    if (start === -1) {
      chunks.push(text.slice(pos));
      break;
    }
    if (endOffset < start + 4) {
      endOffset = text.indexOf("-->", start + 4);
    }
    if (endOffset === -1) {
      chunks.push(text.slice(pos));
      break;
    }
    const body = text.slice(start + 4, endOffset);
    const isPragma = body.trimStart().startsWith("pragma[");
    if (!isPragma) {
      const nestedStart = text.indexOf("<!--", start + 4);
      if (nestedStart !== -1 && nestedStart < endOffset) {
        chunks.push(text.slice(pos, nestedStart));
        pos = nestedStart;
        continue;
      }
    }
    const end = endOffset + 3;
    if (isPragma) {
      const prefix = text.slice(pos, start);
      if (prefix) {
        chunks.push(prefix.trimEnd());
      } else if (chunks.length > 0) {
        chunks[chunks.length - 1] = (chunks[chunks.length - 1] ?? "").trimEnd();
      }
    } else {
      chunks.push(text.slice(pos, end));
    }
    pos = end;
  }
  return chunks.join("");
}

export function stripSakanaPragmas(text: string): string {
  if (!text.includes("<!--")) return text.trim();
  const segments: Array<{ fenced: boolean; text: string }> = [];
  let fenceChar: "`" | "~" | undefined;
  let fenceLen = 0;
  let buffer = "";
  const flush = (fenced: boolean) => {
    if (!buffer) return;
    segments.push({ fenced, text: buffer });
    buffer = "";
  };
  let lineStart = 0;
  while (lineStart < text.length) {
    const nl = text.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? text.length : nl + 1;
    const line = text.slice(lineStart, lineEnd);
    const trimmedLine = line.replace(/\r?\n$/, "");
    if (!fenceChar) {
      const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(trimmedLine);
      if (openMatch?.[1]) {
        const marker = openMatch[1];
        const ch = marker[0] as "`" | "~";
        // Backtick info strings may not contain backticks (CommonMark).
        const rest = trimmedLine.slice(openMatch[0].length);
        if (ch === "~" || !rest.includes("`")) {
          flush(false);
          fenceChar = ch;
          fenceLen = marker.length;
          buffer = line;
          lineStart = lineEnd;
          continue;
        }
      }
      buffer += line;
    } else {
      buffer += line;
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(trimmedLine);
      if (closeMatch?.[1] && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        flush(true);
        fenceChar = undefined;
        fenceLen = 0;
      }
    }
    lineStart = lineEnd;
  }
  flush(Boolean(fenceChar));

  const out: string[] = [];
  for (const segment of segments) {
    if (segment.fenced) {
      out.push(segment.text);
      continue;
    }
    const stripped = stripSakanaPragmasOutsideFences(segment.text);
    if (stripped === "" && segment.text !== "" && out.length > 0) {
      out[out.length - 1] = (out[out.length - 1] ?? "").trimEnd();
    } else {
      out.push(stripped);
    }
  }
  return out.join("").trim();
}

export function extractFinalMessage(agent: AgentName, stdout: string): string {
  if (agent === "antigravity") {
    return extractAntigravityFinalMessage(stdout);
  }

  const values = parseJsonValues(stdout);
  if ((agent === "claude" && hasClaudeErrorResult(values)) || (agent === "sakana" && hasSakanaTerminalError(values))) {
    return "";
  }
  if (agent === "gemini") {
    const deltaMessage = extractGeminiDeltaMessage(values);
    if (deltaMessage) return deltaMessage;
  }

  const candidates = values
    .flatMap((value) => collectCandidates(value, agent))
    .map((candidate) => (agent === "sakana" ? stripSakanaPragmas(candidate) : candidate.trim()))
    .filter(Boolean);
  return candidates.at(-1) ?? "";
}

export function extractNativeSessionId(agent: AgentName, stdout: string): string {
  const records = parseJsonValues(stdout).flatMap(flattenRecords);
  if (agent === "antigravity") {
    for (const record of records) {
      const conversationId =
        asString(record.conversation_id).trim() ||
        asString(asRecord(record.result).conversation_id).trim() ||
        asString(asRecord(record.step_update).conversation_id).trim();
      if (conversationId) return conversationId;
    }
    return "";
  }
  for (const record of records) {
    if (agent === "codex" || agent === "sakana") {
      const threadId = asString(record.thread_id).trim();
      if (asString(record.type).trim().toLowerCase() === "thread.started" && threadId) {
        return threadId;
      }
    }

    if (agent === "opencode") {
      const sessionId = asString(record.sessionID).trim() || asString(record.sessionId).trim();
      if (sessionId) return sessionId;
    }

    const sessionId = asString(record.session_id).trim() || asString(record.sessionId).trim();
    if (sessionId) return sessionId;
  }
  return "";
}

export { extractUsageSummary, fetchModelsDevPricing, priceUsageSummary } from "./usage.js";
export type { UsageContext, UsageCostBreakdown, UsageSummary } from "./usage.js";
