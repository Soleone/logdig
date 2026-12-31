// Agy (Antigravity CLI) transcripts live under ~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl.
// This codec converts them into the Pi session shape that transcript.js and work-blocks.js read.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { JOURNAL_SYSTEM_PROMPT } from "./journal.js";

const TOOL_NAMES = new Map([
  ["run_command", "bash"],
  ["read_file", "read"],
  ["edit_file", "edit"],
  ["replace_file_content", "edit"],
  ["multi_replace_file_content", "edit"],
  ["notebook_edit", "edit"],
  ["write_file", "write"],
  ["write_to_file", "write"],
  ["grep_search", "grep"],
  ["find_by_name", "find"],
  ["list_dir", "ls"],
  ["search_web", "web_search"],
  ["read_url_content", "fetch_content"],
]);

function parseRecords(text) {
  const records = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // Agy may still be writing the last line of an active conversation.
    }
  }
  return records;
}

function conversationIdFromPath(sourcePath) {
  const parts = sourcePath.split(path.sep);
  const generatedIndex = parts.lastIndexOf(".system_generated");
  if (generatedIndex > 0) return parts[generatedIndex - 1];
  const parent = path.basename(path.dirname(sourcePath));
  if (parent && parent !== "." && parent !== path.sep) return parent;
  return path.basename(sourcePath, ".jsonl");
}

function uriToPath(uri) {
  if (typeof uri !== "string" || !uri) return "";
  if (uri.startsWith("file://")) {
    try {
      return fileURLToPath(uri);
    } catch {
      return uri.slice("file://".length);
    }
  }
  return uri;
}

// Reads workspace paths and subagent markers from the sibling conversation_summaries.db when present.
export function loadAgyMetadata(brainDirectory) {
  const metadata = new Map();
  const dbPath = path.join(path.dirname(brainDirectory), "conversation_summaries.db");
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(
      "SELECT conversation_id, workspace_uris, parent_conversation_id, nesting_depth, spawner_conversation_id FROM conversation_summaries",
    ).all();
    for (const row of rows) {
      let cwd = "";
      try {
        const uris = JSON.parse(row.workspace_uris || "[]");
        if (Array.isArray(uris) && uris.length) cwd = uriToPath(uris[0]);
      } catch {
        // Ignore malformed workspace_uris.
      }
      const isSubagent = Boolean(row.parent_conversation_id || row.spawner_conversation_id || Number(row.nesting_depth) > 0);
      metadata.set(row.conversation_id, { cwd, isSubagent });
    }
  } catch {
    // Missing or unreadable database is fine; transcripts still parse with inferred cwd.
  } finally {
    db?.close();
  }
  return metadata;
}

function unwrapUserText(raw) {
  if (typeof raw !== "string") return "";
  let text = raw;
  const outer = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  if (outer) text = outer[1];
  text = text
    .replace(/<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/g, "")
    .replace(/<runtime_info>[\s\S]*?<\/runtime_info>/g, "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "");
  const inner = text.match(/<user_request>([\s\S]*?)<\/user_request>/);
  if (inner) text = inner[1];
  return text.trim();
}

function decodeArgValue(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

function normalizeToolArgs(name, rawArgs) {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return {};
  const decoded = {};
  for (const [key, value] of Object.entries(rawArgs)) {
    decoded[key] = decodeArgValue(value);
  }
  if (name === "bash") {
    return decoded.CommandLine !== undefined ? { command: String(decoded.CommandLine) } : decoded;
  }
  const filePath = decoded.Path ?? decoded.TargetFile ?? decoded.SearchPath ?? decoded.SearchDirectory ?? decoded.DirectoryPath;
  if (filePath !== undefined) {
    const { Path, TargetFile, SearchPath, SearchDirectory, DirectoryPath, ...rest } = decoded;
    return { ...rest, path: String(filePath) };
  }
  return decoded;
}

function inferCwdFromRecords(records) {
  for (const record of records) {
    if (record.type === "USER_INPUT" && typeof record.content === "string") {
      const match = record.content.match(/(?:Command Working Directory:|Active Workspaces:\s*\n-\s*)([^\r\n]+)/);
      if (match?.[1]?.trim()) return match[1].trim();
    }
    if (record.type === "PLANNER_RESPONSE" && Array.isArray(record.tool_calls)) {
      for (const call of record.tool_calls) {
        const rawPath = decodeArgValue(call?.args?.Path ?? call?.args?.TargetFile ?? call?.args?.DirectoryPath);
        if (typeof rawPath === "string" && path.isAbsolute(rawPath)) {
          return path.dirname(rawPath);
        }
      }
    }
  }
  return "";
}

function usageOf(record) {
  if (!Number.isFinite(record.input_tokens) && !Number.isFinite(record.output_tokens)) return undefined;
  return {
    input: record.input_tokens,
    output: record.output_tokens,
    cacheRead: record.cache_read_tokens,
  };
}

function agySessionFromRecords(records, sourcePath, metadata) {
  const id = conversationIdFromPath(sourcePath);
  if (!id || !records.length) throw new Error(`${sourcePath}: empty or invalid Agy transcript`);

  const info = metadata?.get?.(id);
  const header = {
    type: "session",
    id,
    cwd: info?.cwd || inferCwdFromRecords(records),
    timestamp: records.find((record) => typeof record.created_at === "string")?.created_at,
  };

  if (info?.isSubagent) return { header, entries: [], sourcePath };

  // Agy print mode persists its own conversations, so skip LogDig's own summarization prompts.
  const firstUser = records.find((record) => record.type === "USER_INPUT" && typeof record.content === "string");
  if (firstUser && firstUser.content.includes(JOURNAL_SYSTEM_PROMPT)) {
    return { header, entries: [], sourcePath };
  }

  const entries = [];
  const pendingTools = [];

  for (const record of records) {
    const stepId = `step:${record.step_index ?? entries.length}`;
    const timestamp = record.created_at;

    if (record.type === "USER_INPUT") {
      const content = unwrapUserText(record.content);
      if (content) entries.push({ type: "message", id: stepId, timestamp, message: { role: "user", content } });
    } else if (record.type === "PLANNER_RESPONSE") {
      const blocks = [];
      if (typeof record.content === "string" && record.content.trim()) {
        blocks.push({ type: "text", text: record.content.trim() });
      }
      if (Array.isArray(record.tool_calls)) {
        record.tool_calls.forEach((call, index) => {
          const name = TOOL_NAMES.get(call.name) || String(call.name || "").toLowerCase();
          const callId = `${stepId}:call:${index}`;
          pendingTools.push({ id: callId, name });
          blocks.push({ type: "toolCall", id: callId, name, arguments: normalizeToolArgs(name, call.args) });
        });
      }
      if (blocks.length) {
        entries.push({
          type: "message",
          id: stepId,
          timestamp,
          message: {
            role: "assistant",
            content: blocks,
            usage: usageOf(record),
            stopReason: Array.isArray(record.tool_calls) && record.tool_calls.length ? "toolUse" : "stop",
          },
        });
      }
    } else if (record.type === "GENERIC") {
      const tool = pendingTools.shift();
      const text = typeof record.error === "string" && record.error.trim()
        ? record.error.trim()
        : typeof record.content === "string" ? record.content : "";
      const isError = record.status === "ERROR" || (Number.isInteger(record.exit_code) && record.exit_code !== 0);
      entries.push({
        type: "message",
        id: stepId,
        timestamp,
        message: {
          role: "toolResult",
          toolCallId: tool?.id || stepId,
          toolName: tool?.name,
          content: [{ type: "text", text }],
          isError,
        },
      });
    }
  }

  return { header, entries, sourcePath };
}

export function agySessionFromJsonl(text, sourcePath = "<session>", metadata) {
  return agySessionFromRecords(parseRecords(text), sourcePath, metadata);
}

export async function agySessionFromLines(lines, sourcePath = "<session>", metadata) {
  const records = [];
  for await (const line of lines) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // Agy may still be writing the last line of an active conversation.
    }
  }
  return agySessionFromRecords(records, sourcePath, metadata);
}
