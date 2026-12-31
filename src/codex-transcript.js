// Codex session transcripts live under ~/.codex/sessions as JSONL rollout files.
// This codec converts them into the Pi session shape that transcript.js and work-blocks.js read.

const TOOL_NAMES = new Map([
  ["exec", "bash"],
  ["shell", "bash"],
  ["shell_command", "bash"],
  ["exec_command", "bash"],
  ["local_shell_call", "bash"],
  ["read_file", "read"],
  ["write_file", "write"],
  ["edit_file", "edit"],
  ["apply_patch", "apply_patch"],
  ["web_search", "web_search"],
]);

function parseRecords(text) {
  const records = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // Codex may still be writing the last line of an active session.
    }
  }
  return records;
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && typeof block.text === "string" && ["text", "input_text", "output_text"].includes(block.type))
    .map((block) => block.text)
    .join("\n");
}

function isSubagentMeta(payload) {
  if (!payload || typeof payload !== "object") return false;
  if (typeof payload.source === "object" && payload.source !== null && "subagent" in payload.source) return true;
  if (typeof payload.source === "string" && payload.source.toLowerCase().includes("subagent")) return true;
  if (typeof payload.thread_source === "string" && payload.thread_source.toLowerCase().includes("subagent")) return true;
  return false;
}

function isInjectedUserPrompt(text) {
  const trimmed = text.trim();
  return trimmed.startsWith("# AGENTS.md instructions") || trimmed.startsWith("<environment_context>") || trimmed.startsWith("<permissions instructions>");
}

function toolName(name = "") {
  return TOOL_NAMES.get(name) || name.toLowerCase();
}

function parseToolArguments(name, raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return normalizeToolArgs(name, raw);
  }
  if (typeof raw !== "string") return {};
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return normalizeToolArgs(name, parsed);
    }
  } catch {
    // Custom tool calls (like exec or apply_patch) pass plain text rather than JSON.
  }
  return name === "bash" ? { command: trimmed } : { input: trimmed };
}

function normalizeToolArgs(name, args) {
  const { cmd, file_path: filePath, ...rest } = args;
  const normalized = { ...rest };
  if (name === "bash" && cmd !== undefined && normalized.command === undefined) {
    normalized.command = Array.isArray(cmd) ? cmd.join(" ") : cmd;
  }
  if (filePath !== undefined && normalized.path === undefined) {
    normalized.path = filePath;
  }
  return normalized;
}

function usageOf(usage) {
  if (!usage || typeof usage !== "object") return undefined;
  return {
    input: usage.input_tokens,
    output: usage.output_tokens,
    cacheRead: usage.cached_input_tokens,
    cacheWrite: usage.cache_write_input_tokens,
  };
}

function codexSessionFromRecords(records, sourcePath) {
  const metaRecord = records.find((record) => record.type === "session_meta");
  const meta = metaRecord?.payload;
  const id = meta?.id || meta?.session_id;
  if (typeof id !== "string" || !id) throw new Error(`${sourcePath}: missing Codex session id`);

  const turnContext = records.find((record) => record.type === "turn_context");
  const header = {
    type: "session",
    id,
    cwd: (typeof meta?.cwd === "string" && meta.cwd) || (typeof turnContext?.payload?.cwd === "string" && turnContext.payload.cwd) || "",
    timestamp: meta?.timestamp || metaRecord?.timestamp || records.find((record) => typeof record.timestamp === "string")?.timestamp,
  };

  if (isSubagentMeta(meta)) return { header, entries: [], sourcePath };

  const hasEventUserMessages = records.some((record) =>
    record.type === "event_msg" && (
      record.payload?.type === "user_message"
      || (record.payload?.type === "item_completed" && record.payload?.item?.type === "UserMessage")
    )
  );

  const entries = [];
  const toolNames = new Map();
  let lastTotalTokens = 0;

  records.forEach((record, index) => {
    const timestamp = record.timestamp;
    const payload = record.payload;
    if (!payload || typeof payload !== "object") return;

    if (record.type === "event_msg") {
      if (payload.type === "item_completed" && payload.item?.type === "UserMessage") {
        const text = textOf(payload.item.content).trim();
        if (text) entries.push({ type: "message", id: payload.item.id || `user:${index}`, timestamp, message: { role: "user", content: text } });
      } else if (payload.type === "user_message" && typeof payload.message === "string" && payload.message.trim()) {
        entries.push({ type: "message", id: `user:${index}`, timestamp, message: { role: "user", content: payload.message.trim() } });
      } else if (payload.type === "token_count" && payload.info?.last_token_usage) {
        const total = payload.info.total_token_usage?.total_tokens;
        if (Number.isFinite(total) && total <= lastTotalTokens) return;
        if (Number.isFinite(total)) lastTotalTokens = total;
        entries.push({ type: "usage", id: `usage:${index}`, timestamp, usage: usageOf(payload.info.last_token_usage) });
      }
      return;
    }

    if (record.type === "compacted" && typeof payload.message === "string" && payload.message.trim()) {
      entries.push({ type: "compaction", id: `compaction:${index}`, timestamp, summary: payload.message.trim() });
      return;
    }

    if (record.type !== "response_item") return;

    if (payload.type === "message" && payload.role === "user" && !hasEventUserMessages) {
      const text = textOf(payload.content).trim();
      if (text && !isInjectedUserPrompt(text)) {
        entries.push({ type: "message", id: payload.id || `user:${index}`, timestamp, message: { role: "user", content: text } });
      }
    } else if (payload.type === "message" && payload.role === "assistant") {
      const text = textOf(payload.content).trim();
      if (text) {
        entries.push({
          type: "message",
          id: payload.id || `assistant:${index}`,
          timestamp,
          message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" },
        });
      }
    } else if (payload.type === "function_call" || payload.type === "custom_tool_call") {
      const name = toolName(payload.name);
      const callId = payload.call_id || payload.id || `call:${index}`;
      toolNames.set(callId, name);
      const rawArgs = payload.type === "function_call" ? payload.arguments : payload.input;
      entries.push({
        type: "message",
        id: payload.id || `call:${index}`,
        timestamp,
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: callId, name, arguments: parseToolArguments(name, rawArgs) }],
          stopReason: "toolUse",
        },
      });
    } else if (payload.type === "function_call_output" || payload.type === "custom_tool_call_output") {
      const callId = payload.call_id || payload.id || `result:${index}`;
      const output = textOf(payload.output);
      entries.push({
        type: "message",
        id: payload.id || `result:${index}`,
        timestamp,
        message: {
          role: "toolResult",
          toolCallId: callId,
          toolName: toolNames.get(callId),
          content: [{ type: "text", text: output }],
          isError: /^Error\b|Process exited with code [1-9]/m.test(output),
        },
      });
    }
  });

  return { header, entries, sourcePath };
}

export function codexSessionFromJsonl(text, sourcePath = "<session>") {
  return codexSessionFromRecords(parseRecords(text), sourcePath);
}

export async function codexSessionFromLines(lines, sourcePath = "<session>") {
  const records = [];
  for await (const line of lines) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // Codex may still be writing the last line of an active session.
    }
  }
  return codexSessionFromRecords(records, sourcePath);
}
