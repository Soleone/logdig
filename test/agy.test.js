import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { agySessionFromJsonl, loadAgyMetadata } from "../src/agy-transcript.js";
import { agyArguments, createAgyModelClient } from "../src/agy-client.js";
import { JOURNAL_SYSTEM_PROMPT } from "../src/journal.js";
import { agyHistoryDirectory } from "../src/session-sources.js";
import { collectSessions } from "../src/session-runner.js";
import { loadSettings, saveSettings, validateSettings } from "../src/settings.js";
import { eventsForSession, sessionMetrics } from "../src/transcript.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(packageRoot, "bin", "logdig.js");

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], { cwd: packageRoot, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`CLI timed out: ${args.join(" ")}`)); }, 20_000);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timeout); reject(error); });
    child.once("close", (code) => { clearTimeout(timeout); resolve({ code, stdout, stderr }); });
    child.stdin.on("error", (error) => { if (error.code !== "EPIPE") reject(error); });
    child.stdin.end();
  });
}

function fakeSpawn(run) {
  const calls = [];
  const spawnProcess = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    calls.push({ command, args, options });
    queueMicrotask(() => run(child, { command, args }));
    return child;
  };
  return { spawnProcess, calls };
}

test("agySessionFromJsonl unwraps user prompts, maps tool calls/results, tracks usage, and skips LogDig self-runs", () => {
  const sourcePath = "/home/user/.gemini/antigravity-cli/brain/conv-123/.system_generated/logs/transcript.jsonl";
  const jsonl = [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-28T12:00:00Z",
      content: "<USER_REQUEST>\n<t3_code_instructions>ignored</t3_code_instructions>\n<user_request>\nAdd Agy support\n</user_request>\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>",
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-28T12:00:05Z",
      input_tokens: 200,
      cache_read_tokens: 50,
      output_tokens: 40,
      tool_calls: [{ name: "run_command", args: { CommandLine: '"npm test"' } }],
    },
    {
      step_index: 2,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      exit_code: 0,
      created_at: "2026-12-28T12:00:06Z",
      content: "Command exited with code 0.\nAll passed.",
    },
    {
      step_index: 3,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-28T12:00:10Z",
      input_tokens: 100,
      cache_read_tokens: 80,
      output_tokens: 25,
      content: "Added Agy support and verified the tests.",
    },
  ].map((record) => JSON.stringify(record)).join("\n");

  const metadata = new Map([["conv-123", { cwd: "/work/agy-project", isSubagent: false }]]);
  const session = agySessionFromJsonl(jsonl, sourcePath, metadata);
  assert.equal(session.header.id, "conv-123");
  assert.equal(session.header.cwd, "/work/agy-project");

  const events = eventsForSession(session, "UTC");
  assert.ok(events.some((event) => event.kind === "user intent" && event.text === "Add Agy support"));
  assert.ok(events.some((event) => event.kind === "action: bash" && event.text.includes("npm test")));
  assert.ok(events.some((event) => event.kind === "assistant outcome" && event.text.includes("Added Agy support")));

  const metrics = sessionMetrics(session);
  assert.equal(metrics.inputTokens, 300);
  assert.equal(metrics.outputTokens, 65);
  assert.equal(metrics.cacheReadTokens, 130);

  const selfRun = JSON.stringify({
    step_index: 0,
    type: "USER_INPUT",
    created_at: "2026-12-28T12:01:00Z",
    content: `${JOURNAL_SYSTEM_PROMPT}\n\nSummarize this`,
  });
  assert.deepEqual(agySessionFromJsonl(selfRun, sourcePath).entries, []);
});

test("agyArguments and createAgyModelClient normalize replies and report JSON errors", async () => {
  const args = agyArguments({ model: "gemini-4-neon", thinkingLevel: "off" }, "Summarize this");
  assert.ok(args.includes("--output-format"));
  assert.ok(args.includes("--disable-slash-commands"));
  assert.equal(args[args.indexOf("--model") + 1], "gemini-4-neon");
  assert.equal(args[args.indexOf("--effort") + 1], "none");
  assert.ok(args.at(-1).startsWith("--print="));

  const { spawnProcess } = fakeSpawn((child) => {
    child.stdout.end(JSON.stringify({
      conversation_id: "c1",
      status: "SUCCESS",
      response: '{"small":"Done."}\n',
      usage: { input_tokens: 90, output_tokens: 18, cache_read_tokens: 10 },
    }));
    child.emit("close", 0, null);
  });
  const client = createAgyModelClient({ agyCommand: "agy", model: "gemini-4-neon" }, { spawnProcess });
  const reply = await client.complete("Summarize this");
  assert.equal(reply.text, '{"small":"Done."}');
  assert.equal(reply.usages[0].input, 90);
  assert.equal(reply.usages[0].output, 18);
  assert.equal(reply.usages[0].cacheRead, 10);

  const failed = fakeSpawn((child) => {
    child.stdout.end('error: auth required\n' + JSON.stringify({ status: "ERROR", error: "Run agy login" }));
    child.emit("close", 1, null);
  });
  const failClient = createAgyModelClient({ agyCommand: "agy" }, { spawnProcess: failed.spawnProcess });
  await assert.rejects(() => failClient.complete("Summarize this"), /Run agy login/);
});

test("Agy history discovery, sqlite metadata, chunk skipping, and Agy-only CLI backfill work end-to-end", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "logdig-agy-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const agyData = path.join(root, "agy-data");
  const brainDir = path.join(agyData, "brain");
  const env = { AGY_DATA_DIR: agyData };
  assert.equal(await agyHistoryDirectory({}, { env }), undefined);
  await mkdir(brainDir, { recursive: true });
  assert.equal(await agyHistoryDirectory({}, { env }), brainDir);
  assert.equal(await agyHistoryDirectory({ agySessionDirectory: false }, { env }), undefined);

  const base = { cacheDirectory: "/cache", dailyDirectory: "/daily", dailyHeader: "# Projects", piCommand: "pi", timeZone: "UTC" };
  assert.equal(validateSettings({ ...base, summaryBackend: "agy", model: "gemini-4-neon", thinkingLevel: "high" }).model, "gemini-4-neon");
  assert.throws(() => validateSettings({ ...base, summaryBackend: "agy", thinkingLevel: "minimal" }), /With Agy, thinkingLevel/);

  // Create sibling conversation_summaries.db with one main conversation and one subagent conversation.
  const db = new DatabaseSync(path.join(agyData, "conversation_summaries.db"));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      workspace_uris TEXT NOT NULL,
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      spawner_conversation_id TEXT NOT NULL DEFAULT ''
    );
  `);
  db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run("main-conv", JSON.stringify(["file:///work/agy-app"]), "", 0, "");
  db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run("sub-conv", JSON.stringify(["file:///work/agy-app"]), "main-conv", 1, "main-conv");
  db.close();

  const meta = loadAgyMetadata(brainDir);
  assert.equal(meta.get("main-conv").cwd, "/work/agy-app");
  assert.equal(meta.get("sub-conv").isSubagent, true);

  const now = Date.now();
  const mainLogs = path.join(brainDir, "main-conv", ".system_generated", "logs");
  await mkdir(path.join(mainLogs, "chunks", "transcript"), { recursive: true });
  const transcriptText = [
    { step_index: 0, type: "USER_INPUT", created_at: new Date(now - 60_000).toISOString(), content: "Ship Agy support" },
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: new Date(now - 50_000).toISOString(), input_tokens: 40, output_tokens: 10, content: "Shipped Agy support." },
  ].map((record) => JSON.stringify(record)).join("\n");
  await writeFile(path.join(mainLogs, "transcript.jsonl"), transcriptText);
  await writeFile(path.join(mainLogs, "transcript_full.jsonl"), transcriptText);
  await writeFile(path.join(mainLogs, "chunks", "transcript", "00000000.jsonl"), transcriptText);

  const subLogs = path.join(brainDir, "sub-conv", ".system_generated", "logs");
  await mkdir(subLogs, { recursive: true });
  await writeFile(path.join(subLogs, "transcript.jsonl"), transcriptText);

  const collected = await collectSessions({ agySessionDirectory: brainDir, timeZone: "UTC" });
  assert.equal(collected.sessions.length, 2);
  assert.equal(collected.sessions.find((s) => s.header.id === "main-conv").entries.length, 2);
  assert.equal(collected.sessions.find((s) => s.header.id === "sub-conv").entries.length, 0);

  const fakeAgy = path.join(root, "fake-agy.mjs");
  await writeFile(fakeAgy, `#!/usr/bin/env node
if (process.argv.includes("--version")) {
  console.log("1.6.6");
  process.exit(0);
}
const summary = { small: "Shipped Agy support.", medium: "## Outcome\\nDone.", large: "## Work log\\nShipped Agy support." };
console.log(JSON.stringify({
  conversation_id: "summary-run",
  status: "SUCCESS",
  response: JSON.stringify(summary),
  usage: { input_tokens: 40, output_tokens: 15, cache_read_tokens: 0 },
}));
`);
  await chmod(fakeAgy, 0o755);

  await mkdir(path.join(root, "pi-empty"));
  const filePath = path.join(root, "settings.json");
  await saveSettings({
    cacheDirectory: path.join(root, "vault", "LogDig"),
    dailyDirectory: path.join(root, "vault", "Daily"),
    timeZone: "UTC",
    sessionDirectory: path.join(root, "pi-empty"),
    claudeSessionDirectory: false,
    codexSessionDirectory: false,
    agySessionDirectory: brainDir,
    summaryBackend: "agy",
    agyCommand: fakeAgy,
    model: "gemini-4-neon",
    thinkingLevel: "low",
  }, filePath);

  const loaded = await loadSettings({ filePath, env: {}, home: root });
  assert.equal(loaded.summaryBackend, "agy");
  assert.equal(loaded.agyCommand, fakeAgy);

  const cliEnv = { ...process.env, LOGDIG_CONFIG_PATH: filePath, CLAUDE_CONFIG_DIR: path.join(root, "no-claude"), CODEX_HOME: path.join(root, "no-codex") };
  const doctor = await runCli(["doctor"], cliEnv);
  assert.equal(doctor.code, 0, doctor.stderr);
  assert.match(doctor.stdout, /Agy:\s+1\.6\.6/);

  const backfill = await runCli(["backfill", "3"], cliEnv);
  assert.equal(backfill.code, 0, backfill.stderr);
  assert.match(backfill.stdout, /Saved: 1 summary created/);
  const [note] = await readdir(path.join(root, "vault", "Daily"));
  const daily = await readFile(path.join(root, "vault", "Daily", note), "utf8");
  assert.match(daily, /## agy-app/);
  assert.match(daily, /Shipped Agy support\./);
});

test("agyHistoryDirectory discovers T3 Code Antigravity brains alongside CLI brain and collects from both", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "logdig-t3-agy-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const cliBrain = path.join(home, ".gemini", "antigravity-cli", "brain");
  const t3Root = path.join(home, ".t3", "userdata", "providers", "antigravity", "hash-1", "antigravity-acp");
  const t3Brain = path.join(t3Root, "brain");

  assert.equal(await agyHistoryDirectory({}, { env: {}, home }), undefined);

  await mkdir(t3Brain, { recursive: true });
  assert.equal(await agyHistoryDirectory({}, { env: {}, home }), t3Brain);

  await mkdir(cliBrain, { recursive: true });
  assert.deepEqual(await agyHistoryDirectory({}, { env: {}, home }), [cliBrain, t3Brain]);
  assert.equal(await agyHistoryDirectory({ agySessionDirectory: false }, { env: {}, home }), undefined);

  const db = new DatabaseSync(path.join(t3Root, "conversation_summaries.db"));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      workspace_uris TEXT NOT NULL,
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      spawner_conversation_id TEXT NOT NULL DEFAULT ''
    );
  `);
  db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run("t3-conv", JSON.stringify(["file:///work/t3-app"]), "", 0, "");
  db.close();

  const now = Date.now();
  const makeTranscript = (prompt) => [
    { step_index: 0, type: "USER_INPUT", created_at: new Date(now - 60_000).toISOString(), content: prompt },
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: new Date(now - 50_000).toISOString(), content: "Done." },
  ].map((r) => JSON.stringify(r)).join("\n");

  const cliLogs = path.join(cliBrain, "cli-conv", ".system_generated", "logs");
  await mkdir(cliLogs, { recursive: true });
  await writeFile(path.join(cliLogs, "transcript.jsonl"), makeTranscript("From CLI"));

  const t3Logs = path.join(t3Brain, "t3-conv", ".system_generated", "logs");
  await mkdir(t3Logs, { recursive: true });
  await writeFile(path.join(t3Logs, "transcript.jsonl"), makeTranscript("From T3"));

  const collected = await collectSessions({
    agySessionDirectory: await agyHistoryDirectory({}, { env: {}, home }),
    timeZone: "UTC",
  });
  assert.deepEqual(collected.sessions.map((s) => s.header.id).sort(), ["cli-conv", "t3-conv"]);
  assert.equal(collected.sessions.find((s) => s.header.id === "t3-conv").header.cwd, "/work/t3-app");
});
