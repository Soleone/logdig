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

export function agyArguments(settings, prompt) {
  const args = [
    "--output-format", "json",
    "--disable-slash-commands",
  ];
  if (settings.model) args.push("--model", settings.model);
  if (settings.thinkingLevel !== undefined) {
    args.push("--effort", settings.thinkingLevel === "off" ? "none" : settings.thinkingLevel);
  }
  args.push(`--print=${JOURNAL_SYSTEM_PROMPT}\n\n${prompt}`);
  return args;
}

function usageOf(envelope) {
  const usage = envelope.usage || {};
  return {
    input: usage.input_tokens,
    output: usage.output_tokens,
    cacheRead: usage.cache_read_tokens,
  };
}

function parseEnvelope(output) {
  try {
    return JSON.parse(output);
  } catch {
    // Agy may print a diagnostic line before the JSON result envelope.
    const lines = output.split("\n").map((line) => line.trim()).filter(Boolean);
    for (let index = lines.length - 1; index >= 0; index--) {
      if (!lines[index].startsWith("{")) continue;
      try {
        return JSON.parse(lines[index]);
      } catch {
        // Keep scanning upward.
      }
    }
    return undefined;
  }
}

function runAgyPrompt(prompt, settings, spawnProcess) {
  return new Promise((resolve, reject) => {
    const command = settings.agyCommand || "agy";
    const child = spawnCommand(command, agyArguments(settings, prompt), {
      cwd: os.tmpdir(),
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    }, { spawnProcess });
    const decoder = new TextDecoder();
    let output = "";
    let stderr = "";
    let settled = false;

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
      finish(new Error(`Agy summarization timed out after ${timeoutMs / 1000} seconds`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      output += decoder.decode(chunk, { stream: true });
      if (output.length > MAX_STDOUT) {
        child.kill("SIGTERM");
        finish(new Error("Agy summarization output exceeded the size limit"));
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr = appendTail(stderr, chunk, MAX_STDERR);
    });
    child.once("error", (error) => {
      finish(new Error(`Could not start Agy at '${command}': ${error.message}`));
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      output += decoder.decode();
      const envelope = parseEnvelope(output);
      if (envelope && (envelope.status === "ERROR" || envelope.error)) {
        const detail = String(envelope.error || envelope.response || "").slice(0, 500);
        finish(new Error(`Agy summarization failed${detail ? `: ${detail}` : ""}`));
        return;
      }
      if (code !== 0) {
        const detail = stderr.trim();
        finish(new Error(`Agy summarization failed${signal ? ` (${signal})` : ` with exit code ${code}`}${detail ? `: ${detail}` : ""}`));
        return;
      }
      if (!envelope) {
        finish(new Error("Agy summarization returned invalid JSON"));
        return;
      }
      finish(undefined, {
        text: String(envelope.response || "").trim(),
        usages: [usageOf(envelope)],
        provider: "google",
        model: settings.model,
      });
    });
  });
}

export function createAgyModelClient(settings, options = {}) {
  return {
    modelLabel: settings.model || "Agy default",
    cachePolicy: summaryCachePolicy({ ...settings, summaryBackend: "agy" }),
    complete: (prompt) => runAgyPrompt(prompt, settings, options.spawnProcess),
  };
}
