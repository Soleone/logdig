import { stdin, stdout } from "node:process";
import { environmentOverrideFor, environmentOverrides, loadSettings, saveSettings, validateSettings } from "./settings.js";
import { SESSION_CODECS } from "./session-sources.js";
import { BACKEND_NAMES, listBackendEfforts, listBackendModels, listInstalledBackends, resolveSummaryBackend, summaryBackendFor } from "./summary-backends.js";
import { createPromptIO, DEFAULT_PROMPTS, pickModel, pickProvider, pickThinking, promptTextField, validateFolderField } from "./prompt-flows.js";

const SUMMARY_LENGTH_OPTIONS = [
  { value: "small", label: "Small", hint: "the outcome, in 1-2 sentences" },
  { value: "medium", label: "Medium", hint: "goal, progress, status, next" },
  { value: "large", label: "Large", hint: "chronological timeline" },
];

function sourceStatus(value) {
  if (value === false) return "off";
  return value || "auto";
}

function summarizeSources(settings) {
  const off = SESSION_CODECS.filter((codec) => settings[codec.directorySetting] === false).length;
  const custom = SESSION_CODECS.filter((codec) => typeof settings[codec.directorySetting] === "string").length;
  if (!off && !custom) return "all auto";
  const parts = [];
  const autoCount = SESSION_CODECS.length - off - custom;
  if (autoCount) parts.push(`${autoCount} auto`);
  if (custom) parts.push(`${custom} custom`);
  if (off) parts.push(`${off} off`);
  return parts.join(", ");
}

function withOverride(hint, key, env) {
  const variable = environmentOverrideFor(key, env);
  return variable ? `${hint} (env: ${variable})` : hint;
}

export async function editConfig(commandName = "logdig", {
  input = stdin,
  output = stdout,
  env = process.env,
  prompts = DEFAULT_PROMPTS,
  listModels = listBackendModels,
  listEfforts = listBackendEfforts,
  detectBackends = listInstalledBackends,
  resolveBackend = resolveSummaryBackend,
} = {}) {
  const io = createPromptIO({ input, output });
  let settings = await loadSettings({ env, applyEnvironment: false });

  prompts.intro?.("LogDig settings", io);
  prompts.log?.info?.(`File: ${settings.filePath}`, io);

  if (!settings.dailyDirectory || !settings.cacheDirectory) {
    prompts.log?.warn?.(`Run '${commandName} init' first to configure your notes and cache folders.`, io);
    prompts.outro?.("Nothing saved.", io);
    return;
  }

  const activeOverrides = environmentOverrides(env);
  if (activeOverrides.length) {
    prompts.log?.warn?.(`Environment overrides active: ${activeOverrides.join(", ")} (saved changes do not replace env vars).`, io);
  }

  const save = async (candidate, successMessage) => {
    const validated = validateSettings(candidate);
    await saveSettings(validated, settings.filePath);
    settings = { ...validated, filePath: settings.filePath, configured: true };
    prompts.log?.success?.(successMessage, io);
  };

  while (true) {
    const resolvedBackend = await resolveBackend(settings);
    const backend = summaryBackendFor({ summaryBackend: resolvedBackend });
    const providerHint = settings.summaryBackend === "auto"
      ? `auto (${backend.label})`
      : backend.label;
    const headingHint = settings.dailyHeaderAnchor
      ? `${settings.dailyHeader} after ${settings.dailyHeaderAnchor}`
      : settings.dailyHeader;

    const choice = await prompts.select({
      message: "Select a setting to change",
      options: [
        { value: "provider", label: "Summary provider", hint: withOverride(providerHint, "summaryBackend", env) },
        { value: "model", label: "Summary model", hint: withOverride(settings.model || `${backend.label} default`, "model", env) },
        { value: "thinking", label: "Thinking level", hint: withOverride(settings.thinkingLevel || "default", "thinkingLevel", env) },
        { value: "sources", label: "History sources", hint: summarizeSources(settings) },
        { value: "dailyDirectory", label: "Daily-notes folder", hint: withOverride(settings.dailyDirectory, "dailyDirectory", env) },
        { value: "cacheDirectory", label: "Summary cache folder", hint: withOverride(settings.cacheDirectory, "cacheDirectory", env) },
        { value: "heading", label: "Journal heading & anchor", hint: withOverride(headingHint, "dailyHeader", env) },
        { value: "dailySummary", label: "Summary length", hint: withOverride(settings.dailySummary, "dailySummary", env) },
        { value: "runtime", label: "Timezone, automatic capture & CLIs", hint: `${settings.timeZone} · ${settings.concurrency} parallel · capture ${settings.autoCapture ? "on" : "off"}` },
        { value: "done", label: "Done" },
      ],
      ...io,
    });

    if (prompts.isCancel(choice) || choice === "done") {
      prompts.outro?.("Settings saved.", io);
      return;
    }

    if (choice === "provider") {
      const nextProvider = await pickProvider(prompts, settings, { io, detectBackends });
      if (prompts.isCancel(nextProvider)) continue;
      const changed = nextProvider !== settings.summaryBackend;
      const resetOverrides = changed && Boolean(settings.model || settings.thinkingLevel);
      const candidate = {
        ...settings,
        summaryBackend: nextProvider,
        ...(changed ? { model: undefined, thinkingLevel: undefined } : {}),
      };
      await save(candidate, `Summary provider: ${nextProvider}`);
      if (resetOverrides) {
        prompts.log?.info?.("Cleared previous model and thinking overrides for the new provider.", io);
      }
      const nextModel = await pickModel(prompts, settings, { io, env, listModels, resolveBackend });
      if (!prompts.isCancel(nextModel)) {
        await save({ ...settings, model: nextModel || undefined }, `Summary model: ${nextModel || "provider default"}`);
      }
      continue;
    }

    if (choice === "model") {
      const nextModel = await pickModel(prompts, settings, { io, env, listModels, resolveBackend });
      if (prompts.isCancel(nextModel)) continue;
      await save({ ...settings, model: nextModel || undefined }, `Summary model: ${nextModel || `${backend.label} default`}`);
      continue;
    }

    if (choice === "thinking") {
      const nextThinking = await pickThinking(prompts, settings, { io, env, listEfforts, resolveBackend });
      if (prompts.isCancel(nextThinking)) continue;
      await save({ ...settings, thinkingLevel: nextThinking }, `Thinking level: ${nextThinking}`);
      continue;
    }

    if (choice === "sources") {
      while (true) {
        const codecKey = await prompts.select({
          message: "History sources (auto-detected by default)",
          options: [
            ...SESSION_CODECS.map((codec) => ({
              value: codec.directorySetting,
              label: codec.label,
              hint: withOverride(sourceStatus(settings[codec.directorySetting]), codec.directorySetting, env),
            })),
            { value: "back", label: "Back" },
          ],
          ...io,
        });
        if (prompts.isCancel(codecKey) || codecKey === "back") break;
        const codec = SESSION_CODECS.find((item) => item.directorySetting === codecKey);
        const current = settings[codecKey];
        const mode = await prompts.select({
          message: codec.label,
          options: [
            { value: "auto", label: "Auto-detect", hint: "use default folder when present" },
            { value: "custom", label: "Custom folder", hint: typeof current === "string" ? current : "enter path" },
            { value: "off", label: "Off", hint: "skip these sessions" },
          ],
          initialValue: current === false ? "off" : typeof current === "string" ? "custom" : "auto",
          ...io,
        });
        if (prompts.isCancel(mode)) continue;
        if (mode === "auto") {
          await save({ ...settings, [codecKey]: undefined }, `${codec.label}: auto`);
        } else if (mode === "off") {
          await save({ ...settings, [codecKey]: false }, `${codec.label}: off`);
        } else {
          const folder = await promptTextField(prompts, {
            io,
            message: `${codec.label} folder`,
            initialValue: typeof current === "string" ? current : "",
            validate: (value) => validateFolderField(settings, codecKey, value, { writable: false }),
          });
          if (!prompts.isCancel(folder)) {
            await save({ ...settings, [codecKey]: folder }, `${codec.label}: ${folder}`);
          }
        }
      }
      continue;
    }

    if (choice === "dailyDirectory" || choice === "cacheDirectory") {
      const label = choice === "dailyDirectory" ? "Daily-notes folder" : "Summary cache folder";
      const folder = await promptTextField(prompts, {
        io,
        message: label,
        initialValue: settings[choice],
        validate: (value) => validateFolderField(settings, choice, value, { writable: true }),
      });
      if (!prompts.isCancel(folder)) await save({ ...settings, [choice]: folder }, `${label}: ${folder}`);
      continue;
    }

    if (choice === "heading") {
      const nextHeader = await promptTextField(prompts, {
        io,
        message: "Journal heading (e.g. # Projects)",
        initialValue: settings.dailyHeader,
        validate: (value) => validateSettings({ ...settings, dailyHeader: value }).dailyHeader,
      });
      if (prompts.isCancel(nextHeader)) continue;
      const nextAnchor = await promptTextField(prompts, {
        io,
        message: "Anchor heading (blank or 'none' to append at end)",
        initialValue: settings.dailyHeaderAnchor || "",
        validate: (value) => {
          const normalized = !value || value.toLowerCase() === "none" ? "" : value;
          return validateSettings({ ...settings, dailyHeaderAnchor: normalized }).dailyHeaderAnchor;
        },
      });
      if (prompts.isCancel(nextAnchor)) continue;
      await save(
        { ...settings, dailyHeader: nextHeader, dailyHeaderAnchor: nextAnchor },
        `Heading: ${nextHeader}${nextAnchor ? ` (after ${nextAnchor})` : ""}`,
      );
      continue;
    }

    if (choice === "dailySummary") {
      const nextSummary = await prompts.select({
        message: "Daily summary length",
        options: SUMMARY_LENGTH_OPTIONS,
        initialValue: settings.dailySummary,
        ...io,
      });
      if (!prompts.isCancel(nextSummary)) await save({ ...settings, dailySummary: nextSummary }, `Summary length: ${nextSummary}`);
      continue;
    }

    if (choice === "runtime") {
      while (true) {
        const sub = await prompts.select({
          message: "Runtime settings",
          options: [
            { value: "timeZone", label: "Timezone", hint: withOverride(settings.timeZone, "timeZone", env) },
            { value: "concurrency", label: "Parallel sessions", hint: String(settings.concurrency) },
            { value: "autoCapture", label: "Automatic capture", hint: withOverride(settings.autoCapture ? "on" : "off", "autoCapture", env) },
            ...BACKEND_NAMES.map((name) => {
              const info = summaryBackendFor({ summaryBackend: name });
              return {
                value: info.commandSetting,
                label: `${info.label} executable`,
                hint: withOverride(settings[info.commandSetting], info.commandSetting, env),
              };
            }),
            { value: "back", label: "Back" },
          ],
          ...io,
        });
        if (prompts.isCancel(sub) || sub === "back") break;
        if (sub === "timeZone") {
          const nextTz = await promptTextField(prompts, {
            io,
            message: "Timezone (e.g. Europe/Berlin or UTC)",
            initialValue: settings.timeZone,
            validate: (value) => validateSettings({ ...settings, timeZone: value }).timeZone,
          });
          if (!prompts.isCancel(nextTz)) await save({ ...settings, timeZone: nextTz }, `Timezone: ${nextTz}`);
        } else if (sub === "concurrency") {
          const nextConcurrency = await promptTextField(prompts, {
            io,
            message: "Maximum parallel sessions",
            initialValue: String(settings.concurrency),
            validate: (value) => validateSettings({ ...settings, concurrency: value }).concurrency,
          });
          if (!prompts.isCancel(nextConcurrency)) await save({ ...settings, concurrency: nextConcurrency }, `Parallel sessions: ${nextConcurrency}`);
        } else if (sub === "autoCapture") {
          prompts.log?.info?.(`Summarizes recent sessions whenever Pi shuts down, which can delay shutdown and may incur model charges. Needs the Pi extension: '${commandName} pi-install'.`, io);
          const nextCapture = await prompts.confirm({ message: "Capture automatically when Pi shuts down?", initialValue: settings.autoCapture, ...io });
          if (!prompts.isCancel(nextCapture)) await save({ ...settings, autoCapture: nextCapture }, `Automatic capture: ${nextCapture ? "on" : "off"}`);
        } else {
          const nextCommand = await promptTextField(prompts, {
            io,
            message: `Executable or path for ${sub}`,
            initialValue: settings[sub],
            validate: (value) => validateSettings({ ...settings, [sub]: value })[sub],
          });
          if (!prompts.isCancel(nextCommand)) await save({ ...settings, [sub]: nextCommand }, `${sub}: ${nextCommand}`);
        }
      }
    }
  }
}
