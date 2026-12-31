import * as clack from "@clack/prompts";
import { checkDirectory } from "./directories.js";
import { validateSettings } from "./settings.js";
import { listBackendEfforts, listBackendModels, listInstalledBackends, resolveSummaryBackend, summaryBackendFor } from "./summary-backends.js";

export const DEFAULT_PROMPTS = clack;

export const BACKFILL_RANGE_OPTIONS = [
  { value: "all", label: "Everything", hint: "all saved sessions" },
  { value: "90", label: "Last 90 days" },
  { value: "30", label: "Last 30 days" },
  { value: "7", label: "Last 7 days" },
  { value: "3", label: "Last 3 days" },
  { value: "1", label: "Last 1 day" },
];

export async function pickBackfillRange(prompts = DEFAULT_PROMPTS, {
  io = {},
  dryRun = false,
  skipToday = false,
} = {}) {
  const message = `${dryRun ? "Preview" : "Backfill"} how much history?${skipToday ? " (skipping today)" : ""}`;
  const choice = await prompts.select({
    message,
    options: BACKFILL_RANGE_OPTIONS,
    initialValue: "all",
    ...io,
  });
  if (prompts.isCancel?.(choice)) {
    prompts.cancel?.("Backfill cancelled.", io);
    const error = new Error("Backfill cancelled.");
    error.code = "LOGDIG_BACKFILL_CANCELLED";
    throw error;
  }
  return choice;
}

export function createPromptIO({ input, output } = {}) {
  const io = {};
  if (input) io.input = input;
  if (output) io.output = output;
  return io;
}

export async function pickProvider(prompts, settings, {
  io = {},
  detectBackends = listInstalledBackends,
  message = "Summary provider",
} = {}) {
  const backends = await detectBackends(settings);
  const firstInstalled = backends.find((item) => item.installed);
  const options = [
    {
      value: "auto",
      label: "Auto",
      hint: firstInstalled ? `first installed (${firstInstalled.label})` : "first installed",
    },
    ...backends.map((item) => ({
      value: item.id,
      label: item.label,
      hint: item.installed ? "installed" : "not found on PATH",
    })),
  ];
  return prompts.select({
    message,
    options,
    initialValue: settings.summaryBackend || "auto",
    ...io,
  });
}

export async function pickModel(prompts, settings, {
  io = {},
  env = process.env,
  listModels = listBackendModels,
  resolveBackend = resolveSummaryBackend,
  message,
} = {}) {
  const resolvedBackend = await resolveBackend(settings);
  const backend = summaryBackendFor({ summaryBackend: resolvedBackend });
  const spin = typeof prompts.spinner === "function" && (resolvedBackend === "pi" || resolvedBackend === "agy")
    ? prompts.spinner(io)
    : undefined;
  spin?.start(`Loading ${backend.label} models...`);
  let listed;
  try {
    listed = await listModels({ ...settings, summaryBackend: resolvedBackend }, { env });
    spin?.stop(`${backend.label} models ready`);
  } catch {
    spin?.stop(`Could not query ${backend.label} models`);
    listed = { kind: "none", models: [] };
  }

  const discovered = listed?.models || [];
  const options = [
    { value: "", label: `${backend.label} default`, hint: "no LogDig override" },
    ...discovered.map((item) => ({
      value: item.id,
      label: item.label || item.id,
      ...(item.hint ? { hint: item.hint } : item.label && item.label !== item.id ? { hint: item.id } : {}),
    })),
  ];

  if (settings.model && !options.some((option) => option.value === settings.model)) {
    options.splice(1, 0, { value: settings.model, label: settings.model, hint: "current" });
  }

  if (discovered.length === 0) {
    prompts.log?.info?.(`No model list returned by ${backend.label}; using its default.`, io);
  }

  const promptMessage = message || `Summary model (${backend.label})`;
  const initialValue = settings.model || "";
  if (options.length > 10 && typeof prompts.autocomplete === "function") {
    return prompts.autocomplete({
      message: promptMessage,
      options,
      initialValue,
      placeholder: "Type to filter models...",
      maxItems: 12,
      ...io,
    });
  }
  return prompts.select({
    message: promptMessage,
    options,
    initialValue,
    maxItems: 12,
    ...io,
  });
}

export async function pickThinking(prompts, settings, {
  io = {},
  env = process.env,
  listEfforts = listBackendEfforts,
  resolveBackend = resolveSummaryBackend,
  message,
} = {}) {
  const resolvedBackend = await resolveBackend(settings);
  const backend = summaryBackendFor({ summaryBackend: resolvedBackend });
  let choices;
  try {
    choices = await listEfforts({ ...settings, summaryBackend: resolvedBackend }, { env });
  } catch {
    choices = ["default"];
  }
  const options = choices.map((level) => ({
    value: level,
    label: level === "default" ? "Default" : level,
    ...(level === "default" ? { hint: "no LogDig override" } : {}),
  }));
  if (settings.thinkingLevel && !options.some((option) => option.value === settings.thinkingLevel)) {
    options.splice(1, 0, { value: settings.thinkingLevel, label: settings.thinkingLevel, hint: "current" });
  }
  if (choices.length <= 1) {
    prompts.log?.info?.(`No effort levels reported by ${backend.label}; using its default.`, io);
  }
  return prompts.select({
    message: message || `Thinking level (${backend.label})`,
    options,
    initialValue: settings.thinkingLevel || "default",
    ...io,
  });
}

export async function promptTextField(prompts, {
  io = {},
  message,
  initialValue = "",
  placeholder,
  validate,
} = {}) {
  while (true) {
    const raw = await prompts.text({
      message,
      initialValue: String(initialValue ?? ""),
      ...(placeholder ? { placeholder } : {}),
      ...io,
    });
    if (prompts.isCancel(raw)) return raw;
    try {
      return await validate(raw.trim());
    } catch (error) {
      prompts.log?.error?.(error.message, io);
    }
  }
}

export function validateFolderField(settings, key, value, { writable = false } = {}) {
  const validated = validateSettings({ ...settings, [key]: value })[key];
  return checkDirectory(validated, { writable, allowMissing: true }).then(() => validated);
}
