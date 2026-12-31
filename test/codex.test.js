import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { codexSessionFromJsonl } from "../src/codex-transcript.js";
import { codexArguments, createCodexModelClient } from "../src/codex-client.js";
import { codexHistoryDirectory } from "../src/session-sources.js";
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
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    let stdin = "";
    child.stdin.on("data", (chunk) => { stdin += chunk.toString("utf8"); });
    child.stdin.on("end", () => {
      calls.push({ command, args, options, stdin });
      queueMicrotask(() => run(child, { command, args, stdin }));
    });
    return child;
  };
  return { spawnProcess, calls };
}

test("codexSessionFromJsonl parses user messages, assistant replies, tools, usage, and skips subagents", () => {
  const jsonl = [
    { timestamp: "2026-12-28T10:00:00.000Z", type: "session_meta", payload: { id: "codex-1", cwd: "/work/demo", timestamp: "2026-12-28T10:00:00.000Z", source: "cli" } },
    { timestamp: "2026-12-28T10:00:01.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for /work/demo" }] } },
    { timestamp: "2026-12-28T10:00:02.000Z", type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "u1", content: [{ type: "text", text: "Fix the failing build" }] } } },
    { timestamp: "2026-12-28T10:00:05.000Z", type: "response_item", payload: { type: "custom_tool_call", id: "c1", call_id: "call-1", name: "exec", input: "npm test" } },
    { timestamp: "2026-12-28T10:00:06.000Z", type: "response_item", payload: { type: "custom_tool_call_output", id: "o1", call_id: "call-1", output: [{ type: "input_text", text: "All tests passed" }] } },
    { timestamp: "2026-12-28T10:00:07.000Z", type: "response_item", payload: { type: "message", role: "assistant", id: "a1", content: [{ type: "output_text", text: "Fixed the build and verified tests." }] } },
    { timestamp: "2026-12-28T10:00:08.000Z", type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: 150 }, last_token_usage: { input_tokens: 100, cached_input_tokens: 40, cache_write_input_tokens: 0, output_tokens: 50 } } } },
    { timestamp: "2026-12-28T10:00:08.500Z", type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: 150 }, last_token_usage: { input_tokens: 100, cached_input_tokens: 40, cache_write_input_tokens: 0, output_tokens: 50 } } } },
  ].map((record) => JSON.stringify(record)).join("\n");

  const session = codexSessionFromJsonl(jsonl, "codex-1.jsonl");
  assert.equal(session.header.id, "codex-1");
  assert.equal(session.header.cwd, "/work/demo");

  const events = eventsForSession(session, "UTC");
  assert.ok(events.some((event) => event.kind === "user intent" && event.text.includes("Fix the failing build")));
  assert.ok(!events.some((event) => event.text.includes("AGENTS.md")));
  assert.ok(events.some((event) => event.kind === "action: bash" && event.text.includes("npm test")));
  assert.ok(events.some((event) => event.kind === "assistant outcome" && event.text.includes("Fixed the build")));

  const metrics = sessionMetrics(session);
  assert.equal(metrics.inputTokens, 100);
  assert.equal(metrics.outputTokens, 50);
  assert.equal(metrics.cacheReadTokens, 40);

  const subagentJsonl = JSON.stringify({
    timestamp: "2026-12-28T10:00:00.000Z",
    type: "session_meta",
    payload: { id: "codex-sub", cwd: "/work/demo", source: { subagent: "review" } },
  });
  assert.deepEqual(codexSessionFromJsonl(subagentJsonl, "sub.jsonl").entries, []);
});

test("codexArguments and createCodexModelClient invoke ephemeral JSON exec and normalize replies", async () => {
  const args = codexArguments({ model: "gpt-5.4", thinkingLevel: "off" });
  assert.equal(args[0], "exec");
  assert.ok(args.includes("--json"));
  assert.ok(args.includes("--ephemeral"));
  assert.equal(args[args.indexOf("--model") + 1], "gpt-5.4");
  assert.equal(args[args.indexOf("--effort") + 1], "none");
  assert.equal(args.at(-1), "-");

  const { spawnProcess, calls } = fakeSpawn((child) => {
    child.stdout.end([
      JSON.stringify({ type: "thread.started", thread_id: "t1" }),
      JSON.stringify({ type: "item.completed", item: { id: "i1", type: "agent_message", text: '{"small":"Done."}' } }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 80, cached_input_tokens: 20, cache_write_input_tokens: 0, output_tokens: 15 } }),
    ].join("\n") + "\n");
    child.emit("close", 0, null);
  });

  const client = createCodexModelClient({ codexCommand: "codex", model: "gpt-5.4" }, { spawnProcess });
  const reply = await client.complete("Summarize this session");
  assert.equal(reply.text, '{"small":"Done."}');
  assert.equal(reply.usages[0].input, 80);
  assert.equal(reply.usages[0].cacheRead, 20);
  assert.equal(reply.usages[0].output, 15);
  assert.match(calls[0].stdin, /Summarize this session/);
});

test("Codex history folder discovery, settings validation, and Codex-only CLI backfill work end-to-end", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "logdig-codex-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const env = { CODEX_HOME: path.join(root, "codex-home") };
  assert.equal(await codexHistoryDirectory({}, { env }), undefined);
  const codexSessions = path.join(root, "codex-home", "sessions", "2026", "12", "29");
  await mkdir(codexSessions, { recursive: true });
  assert.equal(await codexHistoryDirectory({}, { env }), path.join(root, "codex-home", "sessions"));
  assert.equal(await codexHistoryDirectory({ codexSessionDirectory: false }, { env }), undefined);

  const base = { cacheDirectory: "/cache", dailyDirectory: "/daily", dailyHeader: "# Projects", piCommand: "pi", timeZone: "UTC" };
  assert.equal(validateSettings({ ...base, summaryBackend: "codex", model: "gpt-6-luna", thinkingLevel: "max" }).model, "gpt-6-luna");
  assert.equal(validateSettings({ ...base, summaryBackend: "codex", model: "gpt-6.3-astra", thinkingLevel: "ultra" }).thinkingLevel, "ultra");
  assert.throws(() => validateSettings({ ...base, summaryBackend: "codex", thinkingLevel: "bad level" }), /thinkingLevel/);

  const now = Date.now();
  await writeFile(path.join(codexSessions, "rollout-codex-demo.jsonl"), [
    { timestamp: new Date(now - 60_000).toISOString(), type: "session_meta", payload: { id: "codex-demo-1", cwd: "/work/codex-app", timestamp: new Date(now - 60_000).toISOString(), source: "cli" } },
    { timestamp: new Date(now - 55_000).toISOString(), type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "u1", content: [{ type: "text", text: "Ship the Codex support" }] } } },
    { timestamp: new Date(now - 50_000).toISOString(), type: "response_item", payload: { type: "message", role: "assistant", id: "a1", content: [{ type: "output_text", text: "Implemented Codex support and tests." }] } },
  ].map((record) => JSON.stringify(record)).join("\n"));

  const collected = await collectSessions({ codexSessionDirectory: path.join(root, "codex-home", "sessions"), timeZone: "UTC" });
  assert.equal(collected.sessions.length, 1);
  assert.equal(collected.sessions[0].agent, "codex");

  const fakeCodex = path.join(root, "fake-codex.mjs");
  await writeFile(fakeCodex, `#!/usr/bin/env node
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.180.0");
  process.exit(0);
}
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const summary = { small: "Shipped Codex support.", medium: "## Outcome\\nDone.", large: "## Work log\\nShipped Codex support." };
  console.log(JSON.stringify({ type: "item.completed", item: { id: "i1", type: "agent_message", text: JSON.stringify(summary) } }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 50, cached_input_tokens: 10, cache_write_input_tokens: 0, output_tokens: 20 } }));
});
`);
  await chmod(fakeCodex, 0o755);

  await mkdir(path.join(root, "pi-empty"));
  const filePath = path.join(root, "settings.json");
  await saveSettings({
    cacheDirectory: path.join(root, "vault", "LogDig"),
    dailyDirectory: path.join(root, "vault", "Daily"),
    timeZone: "UTC",
    sessionDirectory: path.join(root, "pi-empty"),
    claudeSessionDirectory: false,
    codexSessionDirectory: path.join(root, "codex-home", "sessions"),
    agySessionDirectory: false,
    summaryBackend: "codex",
    codexCommand: fakeCodex,
    model: "gpt-5.4",
    thinkingLevel: "medium",
  }, filePath);

  const loaded = await loadSettings({ filePath, env: {}, home: root });
  assert.equal(loaded.summaryBackend, "codex");
  assert.equal(loaded.codexCommand, fakeCodex);

  const cliEnv = { ...process.env, LOGDIG_CONFIG_PATH: filePath, CLAUDE_CONFIG_DIR: path.join(root, "no-claude"), AGY_DATA_DIR: path.join(root, "no-agy") };
  const doctor = await runCli(["doctor"], cliEnv);
  assert.equal(doctor.code, 0, doctor.stderr);
  assert.match(doctor.stdout, /Codex:\s+codex-cli 0\.180\.0/);

  const backfill = await runCli(["backfill", "3"], cliEnv);
  assert.equal(backfill.code, 0, backfill.stderr);
  assert.match(backfill.stdout, /Saved: 1 summary created/);
  const [note] = await readdir(path.join(root, "vault", "Daily"));
  const daily = await readFile(path.join(root, "vault", "Daily", note), "utf8");
  assert.match(daily, /## codex-app/);
  assert.match(daily, /Shipped Codex support\./);
});
