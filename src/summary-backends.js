import { commandAvailable, spawnCommand } from "./command-process.js";
import { createAgyModelClient } from "./agy-client.js";
import { createClaudeModelClient } from "./claude-client.js";
import { createCodexModelClient } from "./codex-client.js";
import { createPiModelClient } from "./pi-client.js";
import { BACKEND_EFFORT_LEVELS } from "./settings.js";

// A backend turns a journal prompt into a model reply. Every backend returns the same client
// shape, { modelLabel, cachePolicy, complete(prompt) }, so the journal code never checks which one ran.
const BACKENDS = {
  pi: {
    label: "Pi",
    commandSetting: "piCommand",
    defaultCommand: "pi",
    versionArgs: ["--version", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--offline"],
    defaultModelLabel: "Pi startup default",
    modelHint: "provider/model (run 'pi --list-models' to list)",
    authHint: "If it fails, open Pi and run /login.",
    createClient: createPiModelClient,
  },
  claude: {
    label: "Claude Code",
    commandSetting: "claudeCommand",
    defaultCommand: "claude",
    versionArgs: ["--version"],
    defaultModelLabel: "Claude Code default",
    modelHint: "a Claude Code alias such as haiku or sonnet, or a full model name",
    suggestedModels: [
      { id: "sonnet", label: "Claude Sonnet (latest)" },
      { id: "haiku", label: "Claude Haiku (latest)" },
      { id: "opus", label: "Claude Opus (latest)" },
    ],
    authHint: "If it fails, start 'claude', run /login, then retry.",
    createClient: createClaudeModelClient,
  },
  codex: {
    label: "Codex",
    commandSetting: "codexCommand",
    defaultCommand: "codex",
    versionArgs: ["--version"],
    defaultModelLabel: "Codex default",
    modelHint: "a Codex model name such as gpt-5.4 or o3",
    suggestedModels: [
      { id: "gpt-5.4", label: "GPT-5.4" },
      { id: "o3", label: "o3" },
    ],
    authHint: "If it fails, run 'codex login' and retry.",
    createClient: createCodexModelClient,
  },
  agy: {
    label: "Agy",
    commandSetting: "agyCommand",
    defaultCommand: "agy",
    versionArgs: ["--version"],
    defaultModelLabel: "Agy default",
    modelHint: "an Agy model name such as gemini-helium-medium (run 'agy models' to list)",
    authHint: "If it fails, run 'agy login' and retry.",
    createClient: createAgyModelClient,
  },
};

const AUTO_ORDER = ["pi", "claude", "codex", "agy"];

// "auto" is a setting, not a backend. It is resolved to one of the backends above before any summary runs.
const AUTO = {
  label: "auto (Pi, Claude Code, Codex, or Agy)",
  defaultModelLabel: "backend default",
  modelHint: "provider/model for Pi, or a model name for Claude Code, Codex, or Agy",
};

// Describes the chosen backend for display. Pass a resolved backend name when it is known.
export function summaryBackendFor(settings) {
  const name = settings.summaryBackend || "auto";
  return name === "auto" ? AUTO : BACKENDS[name];
}

// Pi wins when it is installed, so existing Pi setups keep their behavior.
// Otherwise try Claude Code, Codex, and Agy in order.
export async function resolveSummaryBackend(settings) {
  if (settings.summaryBackend && settings.summaryBackend !== "auto") return settings.summaryBackend;
  for (const name of AUTO_ORDER) {
    const backend = BACKENDS[name];
    if (await commandAvailable(settings[backend.commandSetting] || backend.defaultCommand)) return name;
  }
  return "pi";
}

export function thinkingChoicesFor(backendName) {
  const levels = BACKEND_EFFORT_LEVELS[backendName] || ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  return ["default", ...levels];
}

function parseAgyModels(output) {
  const models = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^([A-Za-z0-9][\w.:[\]-]*)(?:\t+|\s{2,})(.+)$/);
    if (match) models.push({ id: match[1], label: match[2].trim() });
  }
  return models;
}

function queryAgyModels(command, { spawnProcess, timeoutMs = 5_000 } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let settled = false;
    const finish = (models) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(models);
    };
    let child;
    try {
      child = spawnCommand(command, ["models"], { stdio: ["ignore", "pipe", "ignore"] }, { spawnProcess });
    } catch {
      finish([]);
      return;
    }
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      finish([]);
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.once("error", () => finish([]));
    child.once("close", (code) => finish(code === 0 ? parseAgyModels(stdout) : []));
  });
}

export async function listBackendModels(settings, options = {}) {
  const backendName = settings.summaryBackend;
  const backend = BACKENDS[backendName];
  if (!backend) return { kind: "none", models: [] };
  if (backendName === "agy") {
    const models = await queryAgyModels(settings.agyCommand || backend.defaultCommand, options);
    return { kind: "available", models };
  }
  if (backend.suggestedModels) return { kind: "common", models: backend.suggestedModels };
  return { kind: "none", models: [] };
}

export function createSummaryClient(settings, options) {
  const backend = BACKENDS[settings.summaryBackend];
  if (!backend) throw new Error("The summary backend must be resolved before summaries start");
  return backend.createClient(settings, options);
}
