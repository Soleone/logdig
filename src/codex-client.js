import os from "node:os";
import { JOURNAL_SYSTEM_PROMPT, summaryCachePolicy } from "./journal.js";
import { spawnCommand } from "./command-process.js";

const MODEL_TIMEOUT_MS = 5 * 60 * 1000;
const THINKING_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_STDOUT = 2_000_000;
const MAX_STDERR = 16_000;

function appendTail(current, chunk, limit) {
  const text = current + chunk.toString("utf8");
  return text.length > limit ? text.slice(-limit) : text;
}

export function codexArguments(settings) {
  // One-shot and ephemeral so LogDig's summary runs never create saved Codex sessions.
  const args = [
    "exec",
    "--json",
    "--ephemeral",
    "--skip-git-repo-check",
    "--sandbox", "read-only",
    "--web-search", "disabled",
    "--no-read-memories",
    "--no-subagents",
    "--color", "never",
  ];
  if (settings.model) args.push("--model", settings.model);
  if (settings.thinkingLevel !== undefined) {
    args.push("--effort", settings.thinkingLevel === "off" ? "none" : settings.thinkingLevel);
  }
  args.push("-");
  return args;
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

function runCodexPrompt(prompt, settings, spawnProcess) {
  return new Promise((resolve, reject) => {
    const command = settings.codexCommand || "codex";
    const child = spawnCommand(command, codexArguments(settings), {
      cwd: os.tmpdir(),
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    }, { spawnProcess });
    const decoder = new TextDecoder();
    let buffer = "";
    let outputLength = 0;
    let stderr = "";
    let settled = false;
    let finalText;
    let failureMessage;
    const usages = [];

    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(result);
    };

    const timeoutMs = settings.thinkingLevel && settings.thinkingLevel !== "off" ? THINKING_TIMEOUT_MS : MODEL_TIMEOUT_MS;
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      finish(new Error(`Codex summarization timed out after ${timeoutMs / 1000} seconds`));
    }, timeoutMs);

    const handleLine = (line) => {
      if (!line.trim()) return;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event.type === "item.completed" && event.item?.type === "agent_message" && typeof event.item.text === "string") {
        finalText = event.item.text;
      } else if (event.type === "turn.completed" && event.usage) {
        const usage = usageOf(event.usage);
        if (usage) usages.push(usage);
      } else if (event.type === "turn.failed" || event.type === "error") {
        failureMessage = event.error?.message || event.message || "Codex turn failed";
      }
    };

    child.stdout.on("data", (chunk) => {
      outputLength += chunk.length;
      if (outputLength > MAX_STDOUT) {
        child.kill("SIGTERM");
        finish(new Error("Codex summarization output exceeded the size limit"));
        return;
      }
      buffer += decoder.decode(chunk, { stream: true });
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        handleLine(line);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr = appendTail(stderr, chunk, MAX_STDERR);
    });
    child.once("error", (error) => {
      finish(new Error(`Could not start Codex at '${command}': ${error.message}`));
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      buffer += decoder.decode();
      if (buffer.trim()) handleLine(buffer);
      if (failureMessage) {
        finish(new Error(`Codex summarization failed: ${String(failureMessage).slice(0, 500)}`));
        return;
      }
      if (code !== 0) {
        const detail = stderr.trim();
        finish(new Error(`Codex summarization failed${signal ? ` (${signal})` : ` with exit code ${code}`}${detail ? `: ${detail}` : ""}`));
        return;
      }
      if (finalText === undefined) {
        finish(new Error("Codex summarization returned no agent message"));
        return;
      }
      finish(undefined, {
        text: finalText.trim(),
        usages,
        provider: "openai",
        model: settings.model,
      });
    });
    child.stdin.once("error", (error) => {
      if (error.code !== "EPIPE") finish(error);
    });
    child.stdin.end(`${JOURNAL_SYSTEM_PROMPT}\n\n${prompt}`);
  });
}

export function createCodexModelClient(settings, options = {}) {
  return {
    modelLabel: settings.model || "Codex default",
    cachePolicy: summaryCachePolicy({ ...settings, summaryBackend: "codex" }),
    complete: (prompt) => runCodexPrompt(prompt, settings, options.spawnProcess),
  };
}
