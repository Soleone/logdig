import { createInterface } from "node:readline";
import { stdin, stdout } from "node:process";
import { checkDirectory } from "./directories.js";
import { environmentOverrideFor, loadSettings, saveSettings, validateSettings } from "./settings.js";
import { listBackendModels, resolveSummaryBackend, summaryBackendFor, thinkingChoicesFor } from "./summary-backends.js";
import { statusPrefix } from "./cli-status.js";

const fields = [
  { key: "dailyDirectory", label: "Daily-notes folder", folder: "write",
    hint: "The folder holding YYYY-MM-DD.md notes, not the vault root." },
  { key: "cacheDirectory", label: "Summary cache folder", folder: "write",
    hint: "Keeps all three summary lengths. Put it inside your vault to browse them in Obsidian." },
  { key: "dailyHeader", label: "Journal heading",
    hint: "One Markdown heading, including its # level, for example # Projects." },
  { key: "dailyHeaderAnchor", label: "Anchor heading", empty: "none",
    hint: "Create the journal section after this heading's full section. Type none to append at the end. Existing sections stay in place." },
  { key: "dailySummary", label: "Daily summary length", choices: ["small", "medium", "large"],
    hint: "Small: a few sentences. Medium: goal, progress, and next steps. Large: a short timeline." },
  { key: "timeZone", label: "Timezone",
    hint: "Determines journal dates and times, for example Europe/Berlin or UTC." },
  { key: "sessionDirectory", label: "Pi session-history folder", folder: "read",
    hint: "The folder containing saved Pi sessions. Missing folders are allowed." },
  { key: "piCommand", label: "Pi executable",
    hint: "A command on your PATH, such as pi, or a full executable path." },
  { key: "model", label: "Summary model", empty: "default",
    hint: "Pi: provider/model. Claude Code, Codex, or Agy: a model name or alias. Type default to remove the LogDig override. Changing the model can require new summaries." },
  { key: "thinkingLevel", label: "Thinking level", empty: "default",
    choices: ["default", "off", "minimal", "low", "medium", "high", "xhigh", "max"],
    hint: "More thinking may take longer and cost more. Model support varies by backend. Default removes the LogDig override." },
  { key: "concurrency", label: "Maximum parallel sessions",
    hint: "A positive integer. Use 1 for sequential processing or to reduce rate-limit pressure." },
  { key: "autoCapture", label: "Automatic capture", choices: ["yes", "no"],
    hint: "Capture on Pi shutdown. Requires the Pi extension; sends selected, redacted history to your model, may incur charges, and can delay shutdown. Redaction is not a complete secret scanner." },
  { key: "claudeSessionDirectory", label: "Claude Code history folder", folder: "read", empty: "auto", off: "off",
    hint: "auto reads ~/.claude/projects when it exists. Type a folder to read another one, or off to skip Claude Code sessions." },
  { key: "summaryBackend", label: "Summary backend", choices: ["auto", "pi", "claude", "codex", "agy"],
    hint: "auto picks the first installed backend (Pi, Claude Code, Codex, Agy). Choose one to pin it. Changing backends resets saved model and thinking overrides." },
  { key: "claudeCommand", label: "Claude Code command",
    hint: "A command on your PATH, such as claude, or a full executable path." },
  { key: "codexSessionDirectory", label: "Codex history folder", folder: "read", empty: "auto", off: "off",
    hint: "auto reads ~/.codex/sessions when it exists. Type a folder to read another one, or off to skip Codex sessions." },
  { key: "codexCommand", label: "Codex command",
    hint: "A command on your PATH, such as codex, or a full executable path." },
  { key: "agySessionDirectory", label: "Agy history folder", folder: "read", empty: "auto", off: "off",
    hint: "auto reads ~/.gemini/antigravity-cli/brain when it exists. Type a folder to read another one, or off to skip Agy sessions." },
  { key: "agyCommand", label: "Agy command",
    hint: "A command on your PATH, such as agy, or a full executable path." },
];

function displayValue(field, value) {
  if (field.off && value === false) return field.off;
  if (typeof value === "boolean") return value ? "yes" : "no";
  return String(value || field.empty || "not configured");
}

export async function editConfig(commandName = "logdig", { input = stdin, output = stdout, env = process.env, listModels = listBackendModels } = {}) {
  let settings = await loadSettings({ env, applyEnvironment: false });
  const print = (text = "") => output.write(`${text}\n`);
  const labelWidth = Math.max(...fields.map((field) => field.label.length));
  const showMenu = () => {
    print("\nLogDig settings");
    print(`Settings: ${settings.filePath}`);
    print("Values below are saved preferences (or defaults). Environment overrides take precedence.");
    print();
    fields.forEach((field, index) => {
      const variable = environmentOverrideFor(field.key, env);
      print(`  ${String(index + 1).padStart(2)}. ${field.label.padEnd(labelWidth)}  ${displayValue(field, settings[field.key])}`);
      if (variable) print(`      Override: ${variable}=${JSON.stringify(env[variable])} (saved changes will not override it)`);
    });
    print("\nChanges save immediately. No summaries or daily notes are written here.");
  };
  showMenu();
  if (!settings.dailyDirectory || !settings.cacheDirectory) {
    print(`\nRun '${commandName} init' first to configure your notes and cache folders.`);
    return;
  }

  const rl = createInterface({ input, output, terminal: Boolean(output.isTTY) && env.TERM !== "dumb" });
  const answers = rl[Symbol.asyncIterator]();
  let interrupted = false;
  const cancel = () => { interrupted = true; rl.close(); };
  rl.on("SIGINT", cancel);
  process.once("SIGINT", cancel);
  const checkInterrupted = () => {
    if (!interrupted) return;
    const error = new Error("Configuration cancelled. Previously saved changes are kept.");
    error.code = "LOGDIG_CONFIG_CANCELLED";
    throw error;
  };
  const ask = async (prompt) => {
    // Piped input can end while its lines are still queued, and newer Node versions throw when prompting a closed interface.
    if (rl.closed) output.write(prompt);
    else {
      rl.setPrompt(prompt);
      rl.prompt();
    }
    const answer = await answers.next();
    checkInterrupted();
    return answer.done ? "q" : answer.value.trim();
  };

  try {
    while (true) {
      const selection = await ask("\nChoose a setting by number or name (q to quit): ");
      if (selection.toLowerCase() === "q") break;
      if (!selection) continue;
      const matches = /^\d+$/.test(selection)
        ? fields.filter((_, index) => index + 1 === Number(selection))
        : fields.filter((field) => `${field.label} ${field.key}`.toLowerCase().includes(selection.toLowerCase()));
      if (matches.length !== 1) {
        print(matches.length
          ? `Please be more specific: ${matches.map((field) => `${fields.indexOf(field) + 1}. ${field.label}`).join("; ")}.`
          : `Choose a number from 1 to ${fields.length}, a setting name, or q.`);
        continue;
      }
      const field = matches[0];
      print(`\n${field.label}`);
      let modelChoices = [];
      let fieldChoices = field.choices;
      if (field.key === "model" || field.key === "thinkingLevel") {
        const resolvedBackend = await resolveSummaryBackend(settings);
        const backend = summaryBackendFor({ summaryBackend: resolvedBackend });
        print(`Current backend: ${backend.label}${settings.summaryBackend === "auto" ? " (from auto)" : ""}`);
        if (field.key === "model") {
          print(`Format: ${backend.modelHint}. Type default to remove the LogDig override.`);
          const listed = await listModels({ ...settings, summaryBackend: resolvedBackend });
          modelChoices = listed?.models || [];
          if (modelChoices.length) {
            const idWidth = Math.max(...modelChoices.map((item) => item.id.length));
            const heading = listed.kind === "available"
              ? "Available models (pick a number, type a model name, or 'default'):"
              : "Common models (pick a number, type any model name, or 'default'):";
            print(heading);
            modelChoices.forEach((item, index) => {
              print(`  ${String(index + 1).padStart(2)}. ${item.id.padEnd(idWidth)}  ${item.label}`);
            });
          }
        } else {
          print(field.hint);
          fieldChoices = thinkingChoicesFor(resolvedBackend);
        }
      } else {
        print(field.hint);
      }
      if (fieldChoices) print(`Available values: ${fieldChoices.join(", ")}`);
      print("Enter keeps the current value. q quits without changing this field.");
      while (true) {
        const value = await ask(`New value [${displayValue(field, settings[field.key])}]: `);
        if (value.toLowerCase() === "q") return;
        if (!value) {
          print("Kept the current value.");
          break;
        }
        let nextSettings;
        let resetOverrides = false;
        try {
          let parsed = value;
          if (field.key === "autoCapture") {
            if (!/^(yes|no|y|n)$/i.test(value)) throw new Error("Please enter yes or no");
            parsed = /^(yes|y)$/i.test(value);
          } else if (field.key === "model" && value.toLowerCase() === "default") parsed = undefined;
          else if (field.key === "model" && modelChoices.length && /^\d+$/.test(value)) {
            const picked = modelChoices[Number(value) - 1];
            if (!picked) throw new Error(`Choose a number from 1 to ${modelChoices.length}, a model name, or default`);
            parsed = picked.id;
          } else if (field.off && value.toLowerCase() === "off") parsed = false;
          else if (field.off && value.toLowerCase() === "auto") parsed = undefined;
          else if (field.key === "dailyHeaderAnchor" && value.toLowerCase() === "none") parsed = "";
          const candidate = { ...settings, [field.key]: parsed };
          if (field.key === "summaryBackend" && parsed.trim().toLowerCase() !== settings.summaryBackend) {
            resetOverrides = Boolean(settings.model || settings.thinkingLevel);
            candidate.model = undefined;
            candidate.thinkingLevel = undefined;
          }
          nextSettings = validateSettings(candidate);
          if (field.folder && nextSettings[field.key]) await checkDirectory(nextSettings[field.key], { writable: field.folder === "write", allowMissing: true });
        } catch (error) {
          print(`  ${error.message}. Let's try that again.`);
          continue;
        }
        checkInterrupted();
        await saveSettings(nextSettings, settings.filePath);
        settings = nextSettings;
        print(`\n${statusPrefix("ok", { isTTY: output.isTTY, term: env.TERM, icons: env.LOGDIG_ICONS !== "0", noColor: env.NO_COLOR !== undefined })}${field.label} saved: ${displayValue(field, settings[field.key])}`);
        if (resetOverrides) print("Model and thinking were reset for the new backend. Choose 9 (Summary model) or 10 (Thinking level) to set overrides.");
        if (field.key === "autoCapture" && settings.autoCapture) print(`If the Pi extension is not installed, run '${commandName} pi-install'.`);
        break;
      }
      showMenu();
    }
  } finally {
    process.removeListener("SIGINT", cancel);
    rl.close();
  }
}
