import { homedir } from "node:os";
import path from "node:path";
import { stdin, stdout } from "node:process";
import { environmentOverrides, saveSettings, validateSettings } from "./settings.js";
import { listBackendModels, listInstalledBackends, resolveSummaryBackend, summaryBackendFor } from "./summary-backends.js";
import { createPromptIO, DEFAULT_PROMPTS, pickModel, pickProvider, promptTextField, validateFolderField } from "./prompt-flows.js";

const SUMMARY_LENGTH_OPTIONS = [
  { value: "small", label: "Small", hint: "the outcome, in 1-2 sentences" },
  { value: "medium", label: "Medium", hint: "goal, progress, status, next" },
  { value: "large", label: "Large", hint: "chronological timeline" },
];

function cancelled() {
  const error = new Error("Setup cancelled. Your settings were not changed.");
  error.code = "LOGDIG_SETUP_CANCELLED";
  return error;
}

export async function configureLogDig(settings, commandName = "logdig", {
  input = stdin,
  output = stdout,
  env = process.env,
  prompts = DEFAULT_PROMPTS,
  listModels = listBackendModels,
  detectBackends = listInstalledBackends,
  resolveBackend = resolveSummaryBackend,
} = {}) {
  const io = createPromptIO({ input, output });
  prompts.intro?.("LogDig setup", io);
  prompts.log?.info?.(`Settings file: ${settings.filePath}`, io);
  prompts.log?.info?.("No history is summarized and no daily notes are written during setup.", io);

  const overrides = environmentOverrides(env);
  if (overrides.length) {
    prompts.log?.warn?.(`Environment overrides active: ${overrides.join(", ")}. They take precedence over saved settings.`, io);
  }

  const defaultDaily = settings.dailyDirectory || path.join(homedir(), "Obsidian", "Daily");
  const dailyDirectory = await promptTextField(prompts, {
    io,
    message: "Daily-notes folder (holding YYYY-MM-DD.md notes)",
    initialValue: defaultDaily,
    validate: (value) => validateFolderField(settings, "dailyDirectory", value || defaultDaily, { writable: true }),
  });
  if (prompts.isCancel(dailyDirectory)) throw cancelled();

  const defaultCache = settings.cacheDirectory || path.join(path.dirname(dailyDirectory), "LogDig");
  const cacheDirectory = await promptTextField(prompts, {
    io,
    message: "Summary cache folder",
    initialValue: defaultCache,
    validate: (value) => validateFolderField(settings, "cacheDirectory", value || defaultCache, { writable: true }),
  });
  if (prompts.isCancel(cacheDirectory)) throw cancelled();

  const dailyHeader = await promptTextField(prompts, {
    io,
    message: "Journal heading (e.g. # Projects)",
    initialValue: settings.dailyHeader || "# Projects",
    validate: (value) => validateSettings({ ...settings, dailyHeader: value || settings.dailyHeader }).dailyHeader,
  });
  if (prompts.isCancel(dailyHeader)) throw cancelled();

  const dailySummary = await prompts.select({
    message: "Daily summary length",
    options: SUMMARY_LENGTH_OPTIONS,
    initialValue: settings.dailySummary || "small",
    ...io,
  });
  if (prompts.isCancel(dailySummary)) throw cancelled();

  const summaryBackend = await pickProvider(prompts, settings, { io, detectBackends });
  if (prompts.isCancel(summaryBackend)) throw cancelled();

  const changedBackend = summaryBackend !== (settings.summaryBackend || "auto");
  const draft = {
    ...settings,
    dailyDirectory,
    cacheDirectory,
    dailyHeader,
    dailySummary,
    summaryBackend,
    ...(changedBackend ? { model: undefined, thinkingLevel: undefined } : {}),
  };

  const selectedModel = await pickModel(prompts, draft, { io, env, listModels, resolveBackend });
  if (prompts.isCancel(selectedModel)) throw cancelled();

  const nextSettings = validateSettings({
    ...draft,
    model: selectedModel || undefined,
  });

  const resolvedBackend = await resolveBackend(nextSettings);
  const backend = summaryBackendFor({ summaryBackend: resolvedBackend });
  prompts.note?.([
    `Daily notes: ${nextSettings.dailyDirectory}/YYYY-MM-DD.md`,
    `Cache:       ${path.join(nextSettings.cacheDirectory, "Sessions")}`,
    `Heading:     ${nextSettings.dailyHeader}`,
    `Summary:     ${nextSettings.dailySummary} (${nextSettings.timeZone})`,
    `Provider:    ${nextSettings.summaryBackend === "auto" ? `auto (${backend.label})` : backend.label}`,
    `Model:       ${nextSettings.model || backend.defaultModelLabel}`,
    "History:     auto-detected (Pi, Claude Code, Codex, Agy)",
  ].join("\n"), "Ready to save", io);

  const shouldSave = await prompts.confirm({
    message: "Save these settings?",
    initialValue: true,
    ...io,
  });
  if (prompts.isCancel(shouldSave) || !shouldSave) {
    prompts.cancel?.("Setup cancelled. Your settings were not changed.", io);
    return undefined;
  }

  const configPath = await saveSettings(nextSettings, settings.filePath);
  prompts.outro?.(`Saved to ${configPath}. Next: ${commandName} doctor, then ${commandName} backfill 1 --dry-run`, io);
  return { settings: nextSettings };
}
