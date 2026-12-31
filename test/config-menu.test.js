import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { editConfig } from "../src/config-menu.js";
import { configureLogDig } from "../src/setup.js";
import { loadSettings, saveSettings } from "../src/settings.js";
import { listBackendEfforts, listBackendModels } from "../src/summary-backends.js";

const CANCEL = Symbol("cancel");

async function workspace(t, { configured = true, overrides = {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "logdig-config-menu-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filePath = path.join(root, "config", "settings.json");
  const settings = {
    dailyDirectory: path.join(root, "daily"),
    cacheDirectory: path.join(root, "cache"),
    dailyHeader: "# Projects",
    dailyHeaderAnchor: "# Log",
    dailySummary: "small",
    timeZone: "UTC",
    piCommand: "pi",
    model: "test/fake",
    thinkingLevel: "max",
    concurrency: 4,
    autoCapture: false,
    summaryBackend: "pi",
    ...overrides,
  };
  if (configured) await saveSettings(settings, filePath);
  return { root, filePath, settings, env: { LOGDIG_CONFIG_PATH: filePath } };
}

function createFakePrompts(answers) {
  const queue = [...answers];
  const calls = [];
  const logs = [];
  const take = (kind, opts) => {
    calls.push({ kind, ...opts });
    if (!queue.length) return Promise.resolve(CANCEL);
    return Promise.resolve(queue.shift());
  };
  return {
    calls,
    logs,
    prompts: {
      intro: (msg) => logs.push(`intro:${msg}`),
      outro: (msg) => logs.push(`outro:${msg}`),
      note: (msg, title) => logs.push(`note:${title}:${msg}`),
      cancel: (msg) => logs.push(`cancel:${msg}`),
      isCancel: (value) => value === CANCEL,
      spinner: () => ({ start: () => {}, stop: () => {} }),
      log: {
        info: (msg) => logs.push(`info:${msg}`),
        warn: (msg) => logs.push(`warn:${msg}`),
        error: (msg) => logs.push(`error:${msg}`),
        success: (msg) => logs.push(`success:${msg}`),
      },
      select: (opts) => take("select", opts),
      autocomplete: (opts) => take("autocomplete", opts),
      text: (opts) => take("text", opts),
      confirm: (opts) => take("confirm", opts),
    },
  };
}

const defaultBackends = async () => [
  { id: "pi", label: "Pi", installed: true },
  { id: "claude", label: "Claude Code", installed: true },
  { id: "codex", label: "Codex", installed: false },
  { id: "agy", label: "Agy", installed: true },
];

async function saved(w) {
  return loadSettings({ filePath: w.filePath, env: {} });
}

test("config menu is simplified, provider-agnostic, and never asks the user to type a model", async (t) => {
  const w = await workspace(t);
  const agyModels = [
    { id: "gemini-4-neon-medium", label: "Gemini Neon (Medium)" },
    { id: "gemini-helium-medium", label: "Gemini Helium (Medium)" },
  ];
  const listModels = async ({ summaryBackend }) => summaryBackend === "agy"
    ? { kind: "available", models: agyModels }
    : { kind: "none", models: [] };

  const { prompts, calls } = createFakePrompts([
    "provider",
    "agy",
    "gemini-helium-medium",
    "thinking",
    "medium",
    "done",
  ]);

  await editConfig("logdig", {
    env: w.env,
    prompts,
    listModels,
    listEfforts: async () => ["default", "off", "low", "medium", "high"],
    detectBackends: defaultBackends,
    resolveBackend: async (s) => s.summaryBackend === "auto" ? "pi" : s.summaryBackend,
  });

  const mainMenu = calls[0];
  assert.equal(mainMenu.kind, "select");
  assert.ok(mainMenu.options.length <= 10, `expected simplified menu, got ${mainMenu.options.length} items`);
  assert.ok(!mainMenu.options.some((o) => /autoCapture|piCommand|claudeCommand/i.test(String(o.value))));

  const modelPrompt = calls[2];
  assert.equal(modelPrompt.kind, "select");
  assert.deepEqual(modelPrompt.options.map((o) => o.value), ["", "gemini-helium-medium", "gemini-4-neon-medium"].sort((a, b) => {
    const order = ["", "gemini-4-neon-medium", "gemini-helium-medium"];
    return order.indexOf(a) - order.indexOf(b);
  }));

  const settings = await saved(w);
  assert.equal(settings.summaryBackend, "agy");
  assert.equal(settings.model, "gemini-helium-medium");
  assert.equal(settings.thinkingLevel, "medium");
  await assert.rejects(readdir(w.settings.dailyDirectory), { code: "ENOENT" });
  await assert.rejects(readdir(w.settings.cacheDirectory), { code: "ENOENT" });
});

test("model picker uses autocomplete for large provider model lists and clears override on default", async (t) => {
  const w = await workspace(t);
  const manyModels = Array.from({ length: 15 }, (_, index) => ({
    id: `anthropic/claude-${index + 1}`,
    label: `anthropic/claude-${index + 1}`,
    hint: "200K ctx, thinking",
  }));
  const { prompts, calls } = createFakePrompts(["model", "", "done"]);

  await editConfig("logdig", {
    env: w.env,
    prompts,
    listModels: async () => ({ kind: "available", models: manyModels }),
    detectBackends: defaultBackends,
    resolveBackend: async () => "pi",
  });

  const modelPrompt = calls[1];
  assert.equal(modelPrompt.kind, "autocomplete");
  assert.equal(modelPrompt.options[0].value, "");
  assert.equal((await saved(w)).model, undefined);
});

test("clearing thinking override in config keeps the selected model", async (t) => {
  const w = await workspace(t);
  const { prompts } = createFakePrompts(["thinking", "default", "done"]);
  await editConfig("logdig", {
    env: w.env,
    prompts,
    listEfforts: async () => ["default", "off", "low", "medium", "high", "max"],
    detectBackends: defaultBackends,
    resolveBackend: async () => "pi",
  });
  const settings = await saved(w);
  assert.equal(settings.thinkingLevel, undefined);
  assert.equal(settings.model, "test/fake");
});

test("history sources submenu configures Pi, Claude Code, Codex, and Agy symmetrically", async (t) => {
  const w = await workspace(t);
  const customPi = path.join(w.root, "custom-pi");
  const { prompts, calls } = createFakePrompts([
    "sources",
    "sessionDirectory", "off",
    "claudeSessionDirectory", "off",
    "sessionDirectory", "custom", customPi,
    "back",
    "done",
  ]);

  await editConfig("logdig", {
    env: w.env,
    prompts,
    listEfforts: async () => ["default", "off", "low", "medium", "high", "max"],
    detectBackends: defaultBackends,
    resolveBackend: async () => "pi",
  });

  const sourcesMenu = calls[1];
  assert.deepEqual(
    sourcesMenu.options.map((o) => o.value),
    ["sessionDirectory", "claudeSessionDirectory", "codexSessionDirectory", "agySessionDirectory", "back"],
  );
  const settings = await saved(w);
  assert.equal(settings.sessionDirectory, customPi);
  assert.equal(settings.claudeSessionDirectory, false);
});

test("folders, headings, summary length, timezone, and concurrency validate and recover locally", async (t) => {
  const w = await workspace(t);
  const notAFolder = path.join(w.root, "file.md");
  await writeFile(notAFolder, "keep this");
  const newDaily = path.join(w.root, "new-daily");

  const { prompts, logs } = createFakePrompts([
    "dailyDirectory", notAFolder, newDaily,
    "heading", "NotAHeading", "## Work", "none",
    "dailySummary", "medium",
    "runtime", "timeZone", "Invalid/Zone", "UTC", "concurrency", "0", "3", "back",
    "done",
  ]);

  await editConfig("logdig", {
    env: w.env,
    prompts,
    listEfforts: async () => ["default", "off", "low", "medium", "high", "max"],
    detectBackends: defaultBackends,
    resolveBackend: async () => "pi",
  });

  assert.ok(logs.some((line) => /error:.*Not a folder/.test(line)));
  assert.ok(logs.some((line) => /error:.*dailyHeader/.test(line)));
  assert.ok(logs.some((line) => /error:.*Invalid timeZone/.test(line)));
  assert.ok(logs.some((line) => /error:.*concurrency/.test(line)));

  const settings = await saved(w);
  assert.equal(settings.dailyDirectory, newDaily);
  assert.equal(settings.dailyHeader, "## Work");
  assert.equal(settings.dailyHeaderAnchor, "");
  assert.equal(settings.dailySummary, "medium");
  assert.equal(settings.concurrency, 3);
  assert.equal(await readFile(notAFolder, "utf8"), "keep this");
  await assert.rejects(readdir(newDaily), { code: "ENOENT" });
});

test("environment overrides are shown in menu hints and never written to saved settings", async (t) => {
  const w = await workspace(t);
  const env = { ...w.env, PI_JOURNAL_THINKING: "off", PI_JOURNAL_DAILY_SUMMARY: "large" };
  const { prompts, calls, logs } = createFakePrompts(["thinking", "low", "done"]);

  await editConfig("logdig", {
    env,
    prompts,
    listEfforts: async () => ["default", "off", "low", "medium", "high"],
    detectBackends: defaultBackends,
    resolveBackend: async () => "pi",
  });

  assert.ok(logs.some((line) => /PI_JOURNAL_THINKING/.test(line)));
  const thinkingOption = calls[0].options.find((o) => o.value === "thinking");
  assert.match(thinkingOption.hint, /env: PI_JOURNAL_THINKING/);
  assert.equal((await saved(w)).thinkingLevel, "low");
  assert.equal((await loadSettings({ env })).thinkingLevel, "off");
});

test("unconfigured users are directed to init without writing settings", async (t) => {
  const w = await workspace(t, { configured: false });
  const { prompts, logs } = createFakePrompts([]);

  await editConfig("logdig", { env: w.env, prompts });

  assert.ok(logs.some((line) => /Run 'logdig init' first/.test(line)));
  await assert.rejects(readFile(w.filePath), { code: "ENOENT" });
});

test("cancelling a sub-prompt returns to the menu and keeps earlier saves", async (t) => {
  const w = await workspace(t);
  const { prompts } = createFakePrompts(["dailySummary", "large", "heading", CANCEL, CANCEL]);

  await editConfig("logdig", {
    env: w.env,
    prompts,
    listEfforts: async () => ["default", "off", "low", "medium", "high", "max"],
    detectBackends: defaultBackends,
    resolveBackend: async () => "pi",
  });

  const settings = await saved(w);
  assert.equal(settings.dailySummary, "large");
  assert.equal(settings.dailyHeader, "# Projects");
});

test("setup wizard is provider-agnostic, picks model from list, and respects cancel/decline", async (t) => {
  const w = await workspace(t, { configured: false });
  const notAFolder = path.join(w.root, "file.md");
  await writeFile(notAFolder, "keep this");

  const { prompts } = createFakePrompts([
    notAFolder, w.settings.dailyDirectory,
    w.settings.cacheDirectory,
    "BadHeading", "## Journal",
    "medium",
    "claude",
    "sonnet",
    true,
  ]);

  const initial = await loadSettings({ filePath: w.filePath, env: {}, home: w.root });
  const result = await configureLogDig(initial, "logdig", {
    env: {},
    prompts,
    listModels: async () => ({ kind: "available", models: [{ id: "sonnet", label: "Claude Sonnet" }] }),
    detectBackends: defaultBackends,
    resolveBackend: async (s) => s.summaryBackend === "auto" ? "claude" : s.summaryBackend,
  });

  assert.ok(result?.settings);
  const persisted = await saved(w);
  assert.equal(persisted.dailyDirectory, w.settings.dailyDirectory);
  assert.equal(persisted.cacheDirectory, w.settings.cacheDirectory);
  assert.equal(persisted.dailyHeader, "## Journal");
  assert.equal(persisted.dailySummary, "medium");
  assert.equal(persisted.summaryBackend, "claude");
  assert.equal(persisted.model, "sonnet");
  assert.equal(persisted.sessionDirectory, undefined);

  const before = await readFile(w.filePath, "utf8");
  const decline = createFakePrompts([
    w.settings.dailyDirectory,
    w.settings.cacheDirectory,
    "# Other",
    "large",
    "agy",
    "",
    false,
  ]);
  const declined = await configureLogDig(persisted, "logdig", {
    env: {},
    prompts: decline.prompts,
    detectBackends: defaultBackends,
    listModels: async () => ({ kind: "available", models: [] }),
    resolveBackend: async (s) => s.summaryBackend,
  });
  assert.equal(declined, undefined);
  assert.equal(await readFile(w.filePath, "utf8"), before);
});

test("listBackendModels parses pi --list-models table output", async () => {
  const spawnProcess = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.kill = () => {};
    queueMicrotask(() => {
      child.stdout.end([
        "provider         model                  context  max-out  thinking  images",
        "anthropic        claude-sonnet-4-6      1M       128K     yes       yes",
        "openai           gpt-4.1                1.0M     32.8K    no        yes",
      ].join("\n"));
      child.emit("close", 0);
    });
    return child;
  };

  const listed = await listBackendModels({ summaryBackend: "pi", piCommand: "pi" }, { spawnProcess });
  assert.equal(listed.kind, "available");
  assert.deepEqual(listed.models, [
    { id: "anthropic/claude-sonnet-4-6", label: "anthropic/claude-sonnet-4-6", hint: "1M ctx, thinking" },
    { id: "openai/gpt-4.1", label: "openai/gpt-4.1", hint: "1.0M ctx" },
  ]);
});

test("listBackendModels and listBackendEfforts read live Codex models_cache.json", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "logdig-codex-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "models_cache.json"), JSON.stringify({
    models: [
      {
        slug: "gpt-6.3-astra",
        display_name: "GPT-6.3-Astra",
        visibility: "list",
        supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "ultra" }, { effort: "persistent" }],
      },
      {
        slug: "gpt-6-luna",
        display_name: "GPT-6-Luna",
        visibility: "list",
        supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "max" }],
      },
      {
        slug: "gpt-reserve",
        display_name: "Hidden",
        visibility: "hide",
        supported_reasoning_levels: [{ effort: "secret" }],
      },
    ],
  }));

  const env = { CODEX_HOME: root };
  const listed = await listBackendModels({ summaryBackend: "codex" }, { env });
  assert.equal(listed.kind, "available");
  assert.deepEqual(listed.models.map((m) => m.id), ["gpt-6.3-astra", "gpt-6-luna"]);
  assert.deepEqual(
    await listBackendEfforts({ summaryBackend: "codex", model: "gpt-6-luna" }, { env }),
    ["default", "low", "medium", "max"],
  );
  assert.deepEqual(
    await listBackendEfforts({ summaryBackend: "codex", model: "gpt-6.3-astra" }, { env }),
    ["default", "low", "high", "ultra", "persistent"],
  );
  assert.deepEqual(
    await listBackendEfforts({ summaryBackend: "codex" }, { env }),
    ["default", "low", "high", "ultra", "persistent", "medium", "max"],
  );
});

test("listBackendModels and listBackendEfforts read live Claude model-catalog and fall back to --help", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "logdig-claude-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalogDir = path.join(root, "cache", "model-catalog");
  await mkdir(catalogDir, { recursive: true });
  await writeFile(path.join(catalogDir, "acct-cc.badges.json"), JSON.stringify({ catalog: { config: { models: [] } } }));
  await writeFile(path.join(catalogDir, "acct-cc.json"), JSON.stringify({
    catalog: {
      config: {
        models: [
          {
            id: "claude-haiku-5-5",
            name: "Haiku 5.5",
            short_name: "Haiku",
            section: "main",
            runtime: { family: "haiku", effort_levels: ["low", "medium", "high", "xhigh", "max"] },
          },
          {
            id: "claude-opus-4-6",
            name: "Opus 4.6",
            short_name: "Opus",
            section: "overflow",
            runtime: { family: "opus", effort_levels: ["low", "medium", "high", "max"] },
          },
          {
            id: "claude-sonnet-4-6",
            name: "Sonnet 4.6",
            section: "deprecated",
            disabled: true,
            runtime: { effort_levels: ["low"] },
          },
        ],
      },
    },
  }));

  const env = { CLAUDE_CONFIG_DIR: root };
  const listed = await listBackendModels({ summaryBackend: "claude" }, { env });
  assert.equal(listed.kind, "available");
  assert.deepEqual(listed.models.map((m) => ({ id: m.id, label: m.label, hint: m.hint })), [
    { id: "claude-haiku-5-5", label: "Haiku 5.5", hint: undefined },
    { id: "claude-opus-4-6", label: "Opus 4.6", hint: "older" },
  ]);
  assert.deepEqual(
    await listBackendEfforts({ summaryBackend: "claude", model: "haiku" }, { env }),
    ["default", "low", "medium", "high", "xhigh", "max"],
  );
  assert.deepEqual(
    await listBackendEfforts({ summaryBackend: "claude", model: "claude-opus-4-6" }, { env }),
    ["default", "low", "medium", "high", "max"],
  );

  // When no catalog cache exists, fall back to claude --help for effort levels.
  const spawnProcess = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.kill = () => {};
    queueMicrotask(() => {
      child.stdout.end("  --effort <level>  Effort level\n                    (low, medium, high, max)\n");
      child.emit("close", 0);
    });
    return child;
  };
  assert.deepEqual(
    await listBackendEfforts({ summaryBackend: "claude" }, { env: { CLAUDE_CONFIG_DIR: path.join(root, "missing") }, spawnProcess }),
    ["default", "low", "medium", "high", "max"],
  );
});

test("listBackendEfforts parses pi --help and agy --help live", async () => {
  const fakeSpawn = (text, { stream = "stdout" } = {}) => () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    queueMicrotask(() => {
      if (stream === "stderr") {
        child.stdout.end();
        child.stderr.end(text);
      } else {
        child.stdout.end(text);
        child.stderr.end();
      }
      child.emit("close", 0);
    });
    return child;
  };

  assert.deepEqual(
    await listBackendEfforts(
      { summaryBackend: "pi", piCommand: "pi" },
      { spawnProcess: fakeSpawn("  --thinking <level>  Set thinking level: off, minimal, low, medium, high, xhigh, max\n") },
    ),
    ["default", "off", "minimal", "low", "medium", "high", "xhigh", "max"],
  );
  assert.deepEqual(
    await listBackendEfforts(
      { summaryBackend: "agy", agyCommand: "agy" },
      { spawnProcess: fakeSpawn("  --effort  Reasoning effort for the current CLI session (none|low|medium|high|xhigh|max)\n", { stream: "stderr" }) },
    ),
    ["default", "off", "low", "medium", "high", "xhigh", "max"],
  );
});

test("automatic capture is switched on and off from the runtime submenu", async (t) => {
  const w = await workspace(t);
  const run = async (answers) => {
    const { prompts, calls, logs } = createFakePrompts(["runtime", "autoCapture", ...answers]);
    await editConfig("logdig", { env: w.env, prompts, resolveBackend: async () => "pi" });
    return { confirm: calls.find((call) => call.kind === "confirm"), logs };
  };
  const enabled = await run([true, "back", "done"]);
  assert.equal(enabled.confirm.initialValue, false);
  assert.ok(enabled.logs.some((line) => /delay shutdown.*charges.*pi-install/.test(line)));
  assert.equal((await saved(w)).autoCapture, true);
  await run([CANCEL, "back", "done"]);
  assert.equal((await saved(w)).autoCapture, true);
  const disabled = await run([false, "back", "done"]);
  assert.equal(disabled.confirm.initialValue, true);
  assert.equal((await saved(w)).autoCapture, false);
});
