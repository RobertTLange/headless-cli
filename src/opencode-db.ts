import { spawnSync } from "node:child_process";
import { isAbsolute, join } from "node:path";

import type { Env } from "./types.js";

type JsonRecord = Record<string, unknown>;

export interface OpencodeDbSchema {
  hasV1Sessions: boolean;
  hasV2Sessions: boolean;
  hasV1Parts: boolean;
  hasV2Parts: boolean;
}

const safeSessionIdPattern = /^[A-Za-z0-9_.:-]{1,256}$/;

function sqlQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function parseJsonRecord(text: string): JsonRecord {
  if (!text) return {};
  try {
    return asRecord(JSON.parse(text) as unknown);
  } catch {
    return {};
  }
}

function runSqlite(
  databasePath: string,
  sql: string,
  options: { json?: boolean; safeMode?: boolean } = {},
): string | undefined {
  const args: string[] = [];
  if (options.safeMode) {
    args.push("-batch", "-nofollow", "-readonly", "-safe");
  }
  if (options.json) {
    args.push("-json");
  }
  args.push(databasePath, sql);
  const result = spawnSync("sqlite3", args, {
    encoding: "utf8",
    ...(options.safeMode ? { maxBuffer: 1024 * 1024, timeout: 5_000 } : {}),
  });
  return result.status === 0 ? result.stdout : undefined;
}

export function opencodeDatabasePath(env: Env): string | undefined {
  const dataDir = env.OPENCODE_DATA_HOME
    ? env.OPENCODE_DATA_HOME
    : env.XDG_DATA_HOME
      ? join(env.XDG_DATA_HOME, "opencode")
      : env.HOME
        ? join(env.HOME, ".local", "share", "opencode")
        : undefined;

  const configuredDb = env.OPENCODE_DB?.trim();
  if (configuredDb) {
    if (configuredDb === ":memory:") return undefined;
    if (isAbsolute(configuredDb)) return configuredDb;
    return dataDir ? join(dataDir, configuredDb) : undefined;
  }
  return dataDir ? join(dataDir, "opencode.db") : undefined;
}

export function detectOpencodeDbSchema(databasePath: string, safeMode = false): OpencodeDbSchema {
  const stdout = runSqlite(
    databasePath,
    "select name from sqlite_master where type = 'table' and name in ('session', 'session_v2', 'message', 'session_message', 'part', 'session_part');",
    { safeMode },
  );
  const tables = new Set(
    (stdout ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  );
  return {
    hasV1Sessions: tables.has("session"),
    hasV2Sessions: tables.has("session_v2"),
    hasV1Parts: tables.has("part") && tables.has("message"),
    hasV2Parts: tables.has("session_part") && tables.has("session_message"),
  };
}

function sessionSelectClause(
  table: "session" | "session_v2",
  whereDirectory: string,
  extraConditions: string[],
): string {
  return [
    "select id, time_updated",
    `from ${table}`,
    `where directory in (${whereDirectory})`,
    ...extraConditions,
  ].join("\n");
}

export function expandOpencodeDirectories(directories: string[]): string[] {
  const expanded = new Set<string>();
  for (const directory of directories) {
    if (!directory) continue;
    expanded.add(directory);
    const forwardSlash = directory.replaceAll("\\", "/");
    if (forwardSlash !== directory) {
      expanded.add(forwardSlash);
    }
  }
  return [...expanded];
}

function queryOpencodeSessions(
  databasePath: string,
  directories: string[],
  extraConditions: string[],
  limit: number,
  safeMode: boolean,
): string[] {
  const normalizedDirectories = expandOpencodeDirectories(directories);
  if (normalizedDirectories.length === 0 || limit <= 0) return [];
  const schema = detectOpencodeDbSchema(databasePath, safeMode);
  const selects: string[] = [];
  const whereDirectory = normalizedDirectories.map(sqlQuote).join(", ");
  if (schema.hasV2Sessions) {
    selects.push(sessionSelectClause("session_v2", whereDirectory, extraConditions));
  }
  if (schema.hasV1Sessions) {
    selects.push(sessionSelectClause("session", whereDirectory, extraConditions));
  }
  if (selects.length === 0) return [];

  const sql = [
    "select id from (",
    selects.join("\nunion all\n"),
    ")",
    "order by time_updated desc",
    `limit ${Math.max(0, selects.length === 1 ? limit : limit * 2)};`,
  ].join("\n");

  const stdout = runSqlite(databasePath, sql, { safeMode });
  if (!stdout) return [];

  const seen = new Set<string>();
  const ids: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const id = line.trim();
    if (!id || seen.has(id)) continue;
    if (safeMode && !safeSessionIdPattern.test(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= limit) break;
  }
  return ids;
}

export function queryLatestOpencodeSessionIds(
  databasePath: string,
  directories: string[],
  startedAtMs: number,
  limit: number,
  safeMode = false,
): string[] {
  const conditions = Number.isFinite(startedAtMs) ? [`and time_updated >= ${Math.floor(startedAtMs)}`] : [];
  return queryOpencodeSessions(databasePath, directories, conditions, limit, safeMode);
}

export function queryOpencodeSessionIdByTitle(
  databasePath: string,
  directories: string[],
  title: string,
  startedAtMs: number,
): string | undefined {
  const conditions = [
    `and title = ${sqlQuote(title)}`,
    ...(Number.isFinite(startedAtMs) ? [`and time_updated >= ${Math.floor(startedAtMs)}`] : []),
  ];
  return queryOpencodeSessions(databasePath, directories, conditions, 1, false)[0];
}

export function queryOpencodeCompletionText(
  databasePath: string,
  sessionId: string,
  startedAtMs: number,
): string {
  if (!sessionId || !safeSessionIdPattern.test(sessionId)) return "";
  const schema = detectOpencodeDbSchema(databasePath);
  const quotedSession = sqlQuote(sessionId);

  if (schema.hasV2Parts) {
    const v2Sql = [
      "select json_extract(session_part.data, '$.text')",
      "from session_part",
      "join session_message on session_message.id = session_part.message_id",
      `where session_part.session_id = ${quotedSession}`,
      "and session_part.type = 'text'",
      "and session_message.type = 'assistant'",
      ...(Number.isFinite(startedAtMs) ? [`and session_part.time_created >= ${Math.floor(startedAtMs)}`] : []),
      "order by case when coalesce(json_extract(session_part.data, '$.native.openai.phase'), json_extract(session_part.data, '$.metadata.openai.phase')) = 'final_answer' then 1 else 0 end desc, session_message.seq desc, session_part.time_created desc, session_part.ordinal desc",
      "limit 1;",
    ].join("\n");
    const v2Text = runSqlite(databasePath, v2Sql)?.trim() ?? "";
    if (v2Text) return v2Text;
  }

  if (schema.hasV1Parts) {
    const v1Sql = [
      "select json_extract(part.data, '$.text')",
      "from part",
      "join message on message.id = part.message_id",
      `where part.session_id = ${quotedSession}`,
      "and json_extract(part.data, '$.type') = 'text'",
      "and json_extract(message.data, '$.role') = 'assistant'",
      ...(Number.isFinite(startedAtMs) ? [`and part.time_created >= ${Math.floor(startedAtMs)}`] : []),
      "order by case when json_extract(part.data, '$.metadata.openai.phase') = 'final_answer' then 1 else 0 end desc, part.time_created desc",
      "limit 1;",
    ].join("\n");
    return runSqlite(databasePath, v1Sql)?.trim() ?? "";
  }

  return "";
}

export function queryOpencodeTranscriptIncludesText(
  databasePath: string,
  sessionId: string,
  text: string,
): boolean {
  if (!sessionId || !safeSessionIdPattern.test(sessionId) || !text) return false;
  const schema = detectOpencodeDbSchema(databasePath);
  const quotedSession = sqlQuote(sessionId);

  if (schema.hasV2Parts) {
    const v2Stdout = runSqlite(
      databasePath,
      [
        "select data as payload from session_part",
        `where session_id = ${quotedSession}`,
        "union all",
        "select data as payload from session_message",
        `where session_id = ${quotedSession};`,
      ].join("\n"),
      { json: true },
    );
    if (v2Stdout?.trim()) {
      try {
        const rows = JSON.parse(v2Stdout) as unknown;
        if (Array.isArray(rows) && rows.some((row) => asString(asRecord(row).payload).includes(text))) {
          return true;
        }
      } catch {
        // Fall through to v1 check.
      }
    }
  }

  if (schema.hasV1Parts) {
    const v1Stdout = runSqlite(
      databasePath,
      [
        "select part.data as part_data",
        "from part",
        `where part.session_id = ${quotedSession}`,
        "order by part.time_created asc;",
      ].join("\n"),
      { json: true },
    );
    if (v1Stdout?.trim()) {
      try {
        const rows = JSON.parse(v1Stdout) as unknown;
        return Array.isArray(rows) && rows.some((row) => asString(asRecord(row).part_data).includes(text));
      } catch {
        return false;
      }
    }
  }

  return false;
}

export function queryOpencodeActivityRecords(databasePath: string, sessionId: string): JsonRecord[] {
  if (!sessionId || !safeSessionIdPattern.test(sessionId)) return [];
  const schema = detectOpencodeDbSchema(databasePath);
  const quotedSession = sqlQuote(sessionId);

  if (schema.hasV2Parts) {
    const v2Records = readV2ActivityRecords(databasePath, quotedSession);
    if (v2Records.length > 0) return v2Records;
  }

  if (schema.hasV1Parts) {
    return readV1ActivityRecords(databasePath, quotedSession);
  }

  return [];
}

function readV2ActivityRecords(databasePath: string, quotedSession: string): JsonRecord[] {
  const messagesStdout = runSqlite(
    databasePath,
    [
      "select id, type, seq, data, time_created, time_updated",
      "from session_message",
      `where session_id = ${quotedSession}`,
      "order by seq asc;",
    ].join("\n"),
    { json: true },
  );
  if (!messagesStdout?.trim()) return [];

  let messages: unknown;
  try {
    messages = JSON.parse(messagesStdout) as unknown;
  } catch {
    return [];
  }
  if (!Array.isArray(messages) || messages.length === 0) return [];

  const partsStdout = runSqlite(
    databasePath,
    [
      "select message_id, ordinal, type, call_id, data, time_created, time_updated",
      "from session_part",
      `where session_id = ${quotedSession}`,
      "order by time_created asc, ordinal asc;",
    ].join("\n"),
    { json: true },
  );
  const partsByMessage = new Map<string, JsonRecord[]>();
  if (partsStdout?.trim()) {
    try {
      const parts = JSON.parse(partsStdout) as unknown;
      if (Array.isArray(parts)) {
        for (const item of parts) {
          const row = asRecord(item);
          const messageId = asString(row.message_id);
          if (!messageId) continue;
          const list = partsByMessage.get(messageId) ?? [];
          list.push(row);
          partsByMessage.set(messageId, list);
        }
      }
    } catch {
      // Ignore malformed parts JSON and continue with messages.
    }
  }

  const events: JsonRecord[] = [];
  for (const item of messages) {
    const row = asRecord(item);
    const messageId = asString(row.id);
    const messageType = asString(row.type).trim().toLowerCase();
    const messageData = parseJsonRecord(asString(row.data));
    const messageTimestamp = row.time_updated ?? row.time_created;

    if (messageType === "user") {
      events.push({
        type: "user",
        role: "user",
        text: asString(messageData.text),
        message: { role: "user" },
        timestamp: messageTimestamp,
      });
      continue;
    }

    if (messageType === "idle") {
      const outcome = asString(messageData.outcome).trim().toLowerCase();
      if (outcome === "succeeded" || !outcome) {
        events.push({
          type: "step-finish",
          role: "assistant",
          part: { type: "step-finish", reason: "stop" },
          message: { role: "assistant", stop_reason: "stop" },
          timestamp: messageTimestamp,
        });
      } else {
        events.push({
          type: "idle",
          role: "system",
          status: outcome,
          message: { role: "system", status: outcome },
          timestamp: messageTimestamp,
        });
      }
      continue;
    }

    if (messageType !== "assistant") continue;

    const finish = asString(messageData.finish).trim().toLowerCase();
    const parts = (partsByMessage.get(messageId) ?? []).sort(
      (left, right) => Number(left.ordinal ?? 0) - Number(right.ordinal ?? 0),
    );
    for (const partRow of parts) {
      const part = parseJsonRecord(asString(partRow.data));
      const partType = asString(part.type || partRow.type).trim().toLowerCase();
      const timestamp = partRow.time_updated ?? partRow.time_created ?? messageTimestamp;
      if (partType === "tool") {
        const callId = asString(part.id || partRow.call_id);
        const status = asString(asRecord(part.state).status).trim().toLowerCase();
        events.push({
          type: "tool_use",
          role: "assistant",
          call_id: callId,
          part,
          message: { role: "assistant" },
          timestamp,
        });
        if (status === "completed" || status === "error") {
          events.push({
            type: "tool_result",
            role: "assistant",
            call_id: callId,
            part,
            message: { role: "assistant" },
            timestamp,
          });
        }
        continue;
      }
      events.push({
        type: partType || "text",
        role: "assistant",
        part,
        message: { role: "assistant", ...(finish ? { stop_reason: finish } : {}) },
        timestamp,
      });
    }

    if (finish === "stop") {
      events.push({
        type: "step-finish",
        role: "assistant",
        part: { type: "step-finish", reason: "stop" },
        message: { role: "assistant", stop_reason: "stop" },
        timestamp: messageTimestamp,
      });
    }
  }
  return events;
}

function readV1ActivityRecords(databasePath: string, quotedSession: string): JsonRecord[] {
  const stdout = runSqlite(
    databasePath,
    [
      "select json_extract(message.data, '$.role') as role, part.data as part_data, part.time_updated as time_updated, part.time_created as time_created",
      "from part",
      "join message on message.id = part.message_id",
      `where part.session_id = ${quotedSession}`,
      "order by part.time_created asc;",
    ].join("\n"),
    { json: true },
  );
  if (!stdout?.trim()) return [];
  try {
    const rows = JSON.parse(stdout) as unknown;
    if (!Array.isArray(rows)) return [];
    return rows.map((row) => {
      const record = asRecord(row);
      const part = parseJsonRecord(asString(record.part_data));
      const role = asString(record.role);
      return {
        type: part.type,
        role,
        part,
        message: { role },
        timestamp: record.time_updated ?? record.time_created,
      };
    });
  } catch {
    return [];
  }
}
