import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { agySessionFromJsonl, agySessionFromLines, loadAgyMetadata } from "./agy-transcript.js";
import { claudeSessionFromJsonl, claudeSessionFromLines, withoutSharedRecords } from "./claude-transcript.js";
import { codexSessionFromJsonl, codexSessionFromLines } from "./codex-transcript.js";
import { sessionFromJsonl, sessionFromLines } from "./transcript.js";

// A codec reads one folder of saved coding-agent sessions and returns the session
// shape the journal pipeline uses: { header, entries, sourcePath }. Adding another
// tool's history means adding a codec here; the summary and daily-note steps stay the same.
// `agent` is written to each note's front matter so the source stays visible.
export const SESSION_CODECS = [
  {
    agent: "pi",
    label: "Pi history",
    directorySetting: "sessionDirectory",
    parse: sessionFromJsonl,
    parseLines: sessionFromLines,
    missingWarning: (directory) => `Pi history folder not found: ${directory}. Check it with 'logdig config', or set it to off.`,
  },
  {
    agent: "claude-code",
    label: "Claude Code history",
    directorySetting: "claudeSessionDirectory",
    parse: claudeSessionFromJsonl,
    parseLines: claudeSessionFromLines,
    collapse: withoutSharedRecords,
    missingWarning: (directory) => `Claude Code history folder not found: ${directory}. Check it with 'logdig config', or set it to off.`,
  },
  {
    agent: "codex",
    label: "Codex history",
    directorySetting: "codexSessionDirectory",
    parse: codexSessionFromJsonl,
    parseLines: codexSessionFromLines,
    missingWarning: (directory) => `Codex history folder not found: ${directory}. Check it with 'logdig config', or set it to off.`,
  },
  {
    agent: "agy",
    label: "Agy history",
    directorySetting: "agySessionDirectory",
    matchFile: (filePath, fileName) => fileName === "transcript.jsonl" && !filePath.split(path.sep).includes("chunks"),
    prepareDirectory: loadAgyMetadata,
    parse: agySessionFromJsonl,
    parseLines: agySessionFromLines,
    missingWarning: (directory) => `Agy history folder not found: ${directory}. Check it with 'logdig config', or set it to off.`,
  },
];

// Resolves an optional history folder: false turns it off, an explicit path is returned even if
// missing (so the user hears about it), and the default folder is skipped silently when absent.
async function optionalHistoryDirectory(configured, defaultDirectory) {
  if (configured === false) return undefined;
  if (configured) return configured;
  try {
    return (await stat(defaultDirectory)).isDirectory() ? defaultDirectory : undefined;
  } catch {
    return undefined;
  }
}

function expandPath(value, home) {
  if (value === "~") return home;
  if (value.startsWith("~/")) return path.join(home, value.slice(2));
  return path.resolve(value);
}

export async function piHistoryDirectory(settings, { env = process.env, home = homedir() } = {}) {
  const agentDirectory = env.PI_CODING_AGENT_DIR || env.PI || path.join(home, ".pi", "agent");
  const defaultDirectory = path.join(expandPath(agentDirectory, home), "sessions");
  return optionalHistoryDirectory(settings.sessionDirectory, defaultDirectory);
}

export async function claudeHistoryDirectory(settings, { env = process.env, home = homedir() } = {}) {
  const defaultDirectory = path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "projects");
  return optionalHistoryDirectory(settings.claudeSessionDirectory, defaultDirectory);
}

export async function codexHistoryDirectory(settings, { env = process.env, home = homedir() } = {}) {
  const defaultDirectory = path.join(env.CODEX_HOME || path.join(home, ".codex"), "sessions");
  return optionalHistoryDirectory(settings.codexSessionDirectory, defaultDirectory);
}

async function t3AgyBrainDirectories(home) {
  const root = path.join(home, ".t3", "userdata", "providers", "antigravity");
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const brains = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const brain = path.join(root, entry.name, "antigravity-acp", "brain");
    try {
      if ((await stat(brain)).isDirectory()) brains.push(brain);
    } catch {
      // Skip provider folders without an ACP brain directory.
    }
  }
  return brains.sort();
}

export async function agyHistoryDirectory(settings, { env = process.env, home = homedir() } = {}) {
  if (settings.agySessionDirectory === false) return undefined;
  if (settings.agySessionDirectory) return settings.agySessionDirectory;
  if (env.AGY_DATA_DIR) {
    return optionalHistoryDirectory(undefined, path.join(env.AGY_DATA_DIR, "brain"));
  }
  const [cliBrain, t3Brains] = await Promise.all([
    optionalHistoryDirectory(undefined, path.join(home, ".gemini", "antigravity-cli", "brain")),
    t3AgyBrainDirectories(home),
  ]);
  const directories = [cliBrain, ...t3Brains].filter(Boolean);
  if (directories.length === 0) return undefined;
  return directories.length === 1 ? directories[0] : directories;
}

export async function historyDirectories(settings, options = {}) {
  const [sessionDirectory, claudeSessionDirectory, codexSessionDirectory, agySessionDirectory] = await Promise.all([
    piHistoryDirectory(settings, options),
    claudeHistoryDirectory(settings, options),
    codexHistoryDirectory(settings, options),
    agyHistoryDirectory(settings, options),
  ]);
  return {
    sessionDirectory,
    claudeSessionDirectory,
    codexSessionDirectory,
    agySessionDirectory,
  };
}
