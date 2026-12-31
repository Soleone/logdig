import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { commandAvailable, spawnCommand } from "./command-process.js";
import { createAgyModelClient } from "./agy-client.js";
import { createClaudeModelClient } from "./claude-client.js";
import { createCodexModelClient } from "./codex-client.js";
import { createPiModelClient } from "./pi-client.js";

const PI_ISOLATED_FLAGS = ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--offline"];
const EFFORT_TOKEN_PATTERN = /^[a-z][a-z0-9_-]*$/;

// A backend turns a journal prompt into a model reply. Every backend returns the same client
// shape, { modelLabel, cachePolicy, complete(prompt) }, so the journal code never checks which one ran.
const BACKENDS = {
  pi: {
    label: "Pi",
    commandSetting: "piCommand",
    defaultCommand: "pi",
    versionArgs: ["--version", ...PI_ISOLATED_FLAGS],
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
    authHint: "If it fails, start 'claude', run /login, then retry.",
    createClient: createClaudeModelClient,
  },
  codex: {
    label: "Codex",
    commandSetting: "codexCommand",
    defaultCommand: "codex",
    versionArgs: ["--version"],
    defaultModelLabel: "Codex default",
    modelHint: "a Codex model name such as gpt-6-luna or gpt-5.4",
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

export const BACKEND_NAMES = ["pi", "claude", "codex", "agy"];

// "auto" is a setting, not a backend. It is resolved to one of the backends above before any summary runs.
const AUTO = {
  label: "auto (first installed)",
  defaultModelLabel: "provider default",
  modelHint: "a model supported by the selected provider",
};

// Describes the chosen backend for display. Pass a resolved backend name when it is known.
export function summaryBackendFor(settings) {
  const name = settings.summaryBackend || "auto";
  return name === "auto" ? AUTO : BACKENDS[name];
}

export async function listInstalledBackends(settings = {}) {
  return Promise.all(BACKEND_NAMES.map(async (id) => {
    const backend = BACKENDS[id];
    const installed = await commandAvailable(settings[backend.commandSetting] || backend.defaultCommand);
    return { id, label: backend.label, installed };
  }));
}

// Try installed backends in order; fall back to the first known backend when none are on PATH.
export async function resolveSummaryBackend(settings) {
  if (settings.summaryBackend && settings.summaryBackend !== "auto") return settings.summaryBackend;
  for (const name of BACKEND_NAMES) {
    const backend = BACKENDS[name];
    if (await commandAvailable(settings[backend.commandSetting] || backend.defaultCommand)) return name;
  }
  return BACKEND_NAMES[0];
}

function uniqueTokens(values, { mapNoneToOff = false } = {}) {
  const seen = new Set();
  const tokens = [];
  for (const raw of values || []) {
    if (typeof raw !== "string") continue;
    let token = raw.trim().toLowerCase();
    if (mapNoneToOff && token === "none") token = "off";
    if (!EFFORT_TOKEN_PATTERN.test(token) || seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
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

function parsePiModels(output) {
  const models = [];
  let sawHeader = false;
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!sawHeader && /^provider\s+model\b/i.test(line)) {
      sawHeader = true;
      continue;
    }
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const [provider, model, context, , thinking] = parts;
    if (!/^[A-Za-z0-9._-]+$/.test(provider) || !/^[A-Za-z0-9][\w.:[\]-]*$/.test(model)) continue;
    const id = `${provider}/${model}`;
    const details = [context && /^\d/.test(context) ? `${context} ctx` : "", thinking === "yes" ? "thinking" : ""].filter(Boolean);
    models.push({ id, label: id, ...(details.length ? { hint: details.join(", ") } : {}) });
  }
  return models;
}

function parsePiEfforts(output) {
  const match = output.match(/--thinking\b[^\n]*?:\s*([a-z0-9_,\s|-]+)/i);
  return match ? uniqueTokens(match[1].split(/[\s,|]+/)) : [];
}

function parseAgyEfforts(output) {
  const match = output.match(/--effort\b[^\n]*?\(([^)]+)\)/i);
  return match ? uniqueTokens(match[1].split(/[\s,|]+/), { mapNoneToOff: true }) : [];
}

function parseClaudeHelpEfforts(output) {
  const match = output.match(/--effort\b[\s\S]{0,160}?\(([^)]+)\)/i);
  return match ? uniqueTokens(match[1].split(/[\s,|]+/)) : [];
}

function queryCommand(command, args, parse, { spawnProcess, timeoutMs = 5_000, includeStderr = false } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(result);
    };
    let child;
    try {
      child = spawnCommand(command, args, { stdio: ["ignore", "pipe", includeStderr ? "pipe" : "ignore"] }, { spawnProcess });
    } catch {
      finish([]);
      return;
    }
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      finish([]);
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    if (includeStderr) child.stderr?.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.once("error", () => finish([]));
    child.once("close", (code) => finish(code === 0 ? parse(includeStderr ? `${stdout}\n${stderr}` : stdout) : []));
  });
}

async function readCodexModels({ env = process.env, home = homedir() } = {}) {
  const cachePath = path.join(env.CODEX_HOME || path.join(home, ".codex"), "models_cache.json");
  let data;
  try {
    data = JSON.parse(await readFile(cachePath, "utf8"));
  } catch {
    return [];
  }
  const models = [];
  for (const item of Array.isArray(data?.models) ? data.models : []) {
    if (!item || typeof item.slug !== "string" || !item.slug.trim() || item.visibility === "hide") continue;
    const id = item.slug.trim();
    const label = typeof item.display_name === "string" && item.display_name.trim() ? item.display_name.trim() : id;
    const efforts = uniqueTokens((item.supported_reasoning_levels || []).map((entry) => entry?.effort));
    models.push({ id, label, ...(efforts.length ? { efforts } : {}) });
  }
  return models;
}

async function readClaudeModels({ env = process.env, home = homedir() } = {}) {
  const catalogDir = path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "cache", "model-catalog");
  let entries;
  try {
    entries = await readdir(catalogDir);
  } catch {
    return [];
  }
  const candidates = entries.filter((name) => name.endsWith("-cc.json") && !name.endsWith(".badges.json"));
  if (!candidates.length) return [];

  let newestPath;
  let newestMtime = -1;
  for (const name of candidates) {
    const filePath = path.join(catalogDir, name);
    try {
      const info = await stat(filePath);
      if (info.mtimeMs > newestMtime) {
        newestMtime = info.mtimeMs;
        newestPath = filePath;
      }
    } catch {
      // Skip unreadable catalog entries.
    }
  }
  if (!newestPath) return [];

  let data;
  try {
    data = JSON.parse(await readFile(newestPath, "utf8"));
  } catch {
    return [];
  }
  const models = [];
  for (const item of Array.isArray(data?.catalog?.config?.models) ? data.catalog.config.models : []) {
    if (!item || typeof item.id !== "string" || !item.id.trim() || item.disabled || item.section === "deprecated") continue;
    const id = item.id.trim();
    const label = typeof item.name === "string" && item.name.trim() ? item.name.trim() : id;
    const efforts = uniqueTokens(item.runtime?.effort_levels);
    const aliases = item.section === "main"
      ? uniqueTokens([item.short_name, item.runtime?.family])
      : [];
    models.push({
      id,
      label,
      ...(item.section === "overflow" ? { hint: "older" } : {}),
      ...(efforts.length ? { efforts } : {}),
      ...(aliases.length ? { aliases } : {}),
    });
  }
  return models;
}

function effortsFromModels(models, selectedModel) {
  if (selectedModel) {
    const target = selectedModel.trim().toLowerCase();
    const match = models.find((item) => item.id.toLowerCase() === target || item.aliases?.includes(target));
    if (match) return match.efforts || [];
  }
  return uniqueTokens(models.flatMap((item) => item.efforts || []));
}

export async function listBackendModels(settings, options = {}) {
  const backendName = settings.summaryBackend;
  const backend = BACKENDS[backendName];
  if (!backend) return { kind: "none", models: [] };
  let models = [];
  if (backendName === "agy") {
    models = await queryCommand(settings.agyCommand || backend.defaultCommand, ["models"], parseAgyModels, options);
  } else if (backendName === "pi") {
    models = await queryCommand(settings.piCommand || backend.defaultCommand, ["--list-models", ...PI_ISOLATED_FLAGS], parsePiModels, options);
  } else if (backendName === "codex") {
    models = await readCodexModels(options);
  } else if (backendName === "claude") {
    models = await readClaudeModels(options);
  }
  return { kind: models.length ? "available" : "none", models };
}

export async function listBackendEfforts(settings, options = {}) {
  const backendName = settings.summaryBackend;
  const backend = BACKENDS[backendName];
  if (!backend) return ["default"];

  let efforts = [];
  if (backendName === "pi") {
    efforts = await queryCommand(settings.piCommand || backend.defaultCommand, ["--help", ...PI_ISOLATED_FLAGS], parsePiEfforts, { ...options, includeStderr: true });
  } else if (backendName === "agy") {
    efforts = await queryCommand(settings.agyCommand || backend.defaultCommand, ["--help"], parseAgyEfforts, { ...options, includeStderr: true });
  } else if (backendName === "codex") {
    const models = options.models ?? await readCodexModels(options);
    efforts = effortsFromModels(models, settings.model);
  } else if (backendName === "claude") {
    const models = options.models ?? await readClaudeModels(options);
    efforts = models.length
      ? effortsFromModels(models, settings.model)
      : await queryCommand(settings.claudeCommand || backend.defaultCommand, ["--help"], parseClaudeHelpEfforts, { ...options, includeStderr: true });
  }
  return ["default", ...efforts];
}

export function createSummaryClient(settings, options) {
  const backend = BACKENDS[settings.summaryBackend];
  if (!backend) throw new Error("The summary backend must be resolved before summaries start");
  return backend.createClient(settings, options);
}
