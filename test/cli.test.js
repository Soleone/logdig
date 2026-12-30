import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadSettings, saveSettings } from "../src/settings.js";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const cliPath = path.join(packageRoot, "bin", "logdig.js");

async function workspace(t, { configured = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "logdig-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filePath = path.join(root, "config", "settings.json");
  const sessionDirectory = path.join(root, "pi", "sessions");
  const callsPath = path.join(root, "pi-calls.jsonl");
  await mkdir(sessionDirectory, { recursive: true });
  const fakeScript = path.join(root, "fake-pi.mjs");
  await writeFile(fakeScript, `#!/usr/bin/env node
import { appendFileSync, existsSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + "\\n");
if (args.includes("--version")) console.log("test-pi 1.0");
else if (args[0] === "install" || args[0] === "remove") console.log("Extension " + args[0]);
else {
  let prompt = "";
  for await (const chunk of process.stdin) prompt += chunk;
  if (process.env.LOGDIG_TEST_MODEL_ERROR) {
    console.error("No authentication configured; open Pi and run /login");
    process.exitCode = 1;
  } else {
    if (process.env.LOGDIG_TEST_ORDERING_GATE) {
      if (prompt.includes("Wait for later sessions")) {
        while (!existsSync(process.env.LOGDIG_TEST_ORDERING_GATE)) await new Promise((resolve) => setTimeout(resolve, 10));
      } else appendFileSync(process.env.LOGDIG_TEST_ORDERING_GATE, "later session finished\\n");
    }
    const text = JSON.stringify({ small: "Improved the demo and verified its tests.", medium: "## Goal\\nImprove the demo.\\n\\n## Status\\nTests passed.", large: "Reviewed the demo, made the change, and ran its tests." });
    const usage = { input: 120, output: 30, cacheRead: 450, cacheWrite: 0, cost: { total: 0.025 } };
    for (const event of [
      { type: "session", id: "fake-run" },
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], usage, stopReason: "stop" } },
      { type: "agent_settled" },
    ]) console.log(JSON.stringify(event));
  }
}
`, { mode: 0o755 });
  let piCommand = fakeScript;
  if (process.platform === "win32") {
    piCommand = path.join(root, "fake-pi.cmd");
    await writeFile(piCommand, `@"${process.execPath}" "${fakeScript}" %*\r\n`);
  }
  const settings = {
    cacheDirectory: path.join(root, "vault", "LogDig"),
    dailyDirectory: path.join(root, "vault", "Daily Notes"),
    dailyHeader: "# Projects",
    dailySummary: "small",
    timeZone: "UTC",
    sessionDirectory,
    claudeSessionDirectory: false,
    codexSessionDirectory: false,
    agySessionDirectory: false,
    piCommand,
    model: "test/fake",
    autoCapture: false,
  };
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith("PI_JOURNAL_") && !key.startsWith("LOGDIG_") && key !== "PI_CODING_AGENT_SESSION_DIR",
  ));
  // Keeps tests off the real ~/.claude, ~/.codex, and ~/.gemini folders, which backfill reads automatically.
  Object.assign(env, {
    LOGDIG_CONFIG_PATH: filePath,
    PI_CODING_AGENT_DIR: path.join(root, "pi"),
    CLAUDE_CONFIG_DIR: path.join(root, "claude-config"),
    CODEX_HOME: path.join(root, "codex-home"),
    AGY_DATA_DIR: path.join(root, "agy-data"),
    PI_OFFLINE: "1",
  });
  if (configured) await saveSettings(settings, filePath);
  else env.PI_JOURNAL_PI_COMMAND = piCommand;
  return { root, env, filePath, settings, callsPath };
}

function runCli(args, env, { input = "", onOutput } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], { cwd: packageRoot, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`CLI timed out: ${args.join(" ")}`)); }, 10_000);
    child.stdout.on("data", (chunk) => { stdout += chunk; onOutput?.(stdout, child); });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timeout); reject(error); });
    child.once("close", (code, signal) => { clearTimeout(timeout); resolve({ code, signal, stdout, stderr }); });
    child.stdin.on("error", (error) => { if (error.code !== "EPIPE") reject(error); });
    if (input !== null) child.stdin.end(input);
  });
}

async function addSession(settings, { id = "demo-session", timestamp = Date.now() - 5_000 } = {}) {
  const records = [
    { type: "session", version: 3, id, cwd: "/work/demo-project", timestamp: new Date(timestamp).toISOString() },
    { type: "message", timestamp, message: { role: "user", content: "Make this nicer. api_key=private-value" } },
    { type: "message", timestamp: timestamp + 1_000, message: { role: "assistant", content: "Improved it and tests passed.", stopReason: "stop" } },
  ];
  await writeFile(path.join(settings.sessionDirectory, `${id}.jsonl`), records.map((record) => JSON.stringify(record)).join("\n"));
  return new Date(timestamp).toISOString().slice(0, 10);
}

async function calls(callsPath) {
  try {
    return (await readFile(callsPath, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

test("CLI help and subcommand help work before setup without writing settings", async (t) => {
  const w = await workspace(t, { configured: false });
  for (const args of [[], ["--help"], ["init", "--help"], ["backfill", "--help"], ["status", "--help"]]) {
    const result = await runCli(args, w.env);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /backfill 1 --dry-run/);
    assert.match(result.stdout, /status \[N\|all\] \[--json\]/);
    assert.match(result.stdout, /no install needed/);
    assert.doesNotMatch(result.stdout, /Daily-notes folder \[/);
  }
  await assert.rejects(readFile(w.filePath), { code: "ENOENT" });
  assert.deepEqual(await calls(w.callsPath), []);
});

test("redirected config remains read-only even when given menu input", async (t) => {
  const w = await workspace(t);
  const before = await readFile(w.filePath, "utf8");
  const result = await runCli(["config"], { ...w.env, PI_JOURNAL_DAILY_SUMMARY: "large" }, { input: "11\n2\nq\n" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /"dailySummary": "large"/);
  assert.match(result.stdout, /"concurrency": 4/);
  assert.match(result.stdout, /Environment overrides: PI_JOURNAL_DAILY_SUMMARY/);
  assert.doesNotMatch(result.stdout, /Choose a setting|New value|saved:/);
  assert.equal(await readFile(w.filePath, "utf8"), before);
  assert.deepEqual(await calls(w.callsPath), []);
});

test("setup explains choices and recovers locally from invalid paths, headings, summaries, timezone, model, thinking, concurrency, and yes/no input", async (t) => {
  const w = await workspace(t, { configured: false });
  const notAFolder = path.join(w.root, "a-file.md");
  await writeFile(notAFolder, "keep this");
  const input = [
    notAFolder, w.settings.dailyDirectory,
    w.settings.cacheDirectory,
    "Log", "## Log",
    "Log", "# Log",
    "tiny", "MEDIUM",
    "Not/A_Timezone", "UTC",
    "pi",
    "maybe", "yes",
    notAFolder, w.settings.sessionDirectory,
    w.settings.piCommand,
    "invalid-model", "test/fake",
    "ultra", "MAX",
    "0", "1.5", "2",
    "later", "no",
    "no",
    "yes",
  ].join("\n") + "\n";
  const result = await runCli(["init"], w.env, { input });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Let's try that again/);
  assert.match(result.stdout, /Ready to save/);
  assert.match(result.stdout, /Heading for journal entries \[# Projects\]/);
  assert.match(result.stdout, /grouped by project, then by time/);
  assert.match(result.stdout, /No history is summarized/);
  assert.match(result.stderr, /Environment overrides are active/);
  const saved = await loadSettings({ filePath: w.filePath, env: {}, home: w.root });
  assert.equal(saved.dailyHeader, "## Log");
  assert.equal(saved.dailyHeaderAnchor, "# Log");
  assert.match(result.stdout, /Anchor:\s+# Log/);
  assert.equal(saved.dailySummary, "medium");
  assert.equal(saved.timeZone, "UTC");
  assert.equal(saved.model, "test/fake");
  assert.equal(saved.thinkingLevel, "max");
  assert.equal(saved.concurrency, 2);
  assert.match(result.stdout, /Parallel sessions:\s+2/);
  assert.match(result.stdout, /Thinking:\s+max/);
  assert.equal(saved.autoCapture, false);
  assert.equal(await readFile(notAFolder, "utf8"), "keep this");
  await assert.rejects(readdir(w.settings.cacheDirectory), { code: "ENOENT" });
  await assert.rejects(readdir(w.settings.dailyDirectory), { code: "ENOENT" });
  assert.deepEqual(await calls(w.callsPath), []);
});

test("declining setup confirmation preserves the existing settings byte for byte", async (t) => {
  const w = await workspace(t);
  const before = await readFile(w.filePath, "utf8");
  const input = ["", "", "", "", "", "", "", "no", "no", "no", "no"].join("\n") + "\n";
  const result = await runCli(["init"], w.env, { input });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /settings were not changed/);
  assert.equal(await readFile(w.filePath, "utf8"), before);
  assert.deepEqual(await calls(w.callsPath), []);
});

test("setup keeps or clears a saved anchor heading", async (t) => {
  const w = await workspace(t);
  await saveSettings({ ...w.settings, dailyHeaderAnchor: "# Log" }, w.filePath);
  for (const answer of ["", "none"]) {
    const input = ["", "", "", answer, "", "", "", "no", "no", "no", "yes"].join("\n") + "\n";
    const result = await runCli(["init"], w.env, { input });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Anchor heading .*\[# Log\]/);
    const saved = await loadSettings({ filePath: w.filePath, env: {} });
    assert.equal(saved.dailyHeaderAnchor, answer === "none" ? "" : "# Log");
  }
  assert.deepEqual(await calls(w.callsPath), []);
});

test("backfill uses the configured anchor without modifying notes during preview", async (t) => {
  const w = await workspace(t);
  await saveSettings({ ...w.settings, dailyHeaderAnchor: "# Log" }, w.filePath);
  const date = await addSession(w.settings);
  await mkdir(w.settings.dailyDirectory, { recursive: true });
  const dailyPath = path.join(w.settings.dailyDirectory, `${date}.md`);
  const before = "# Log\n\nHandwritten log.\n\n## Detail\n\nKeep detail.\n\n";
  const after = "# Tasks\n\nKeep tasks.\n";
  await writeFile(dailyPath, before + after);
  const config = await runCli(["config"], w.env);
  assert.equal(config.code, 0, config.stderr);
  assert.match(config.stdout, /"dailyHeaderAnchor": "# Log"/);
  const preview = await runCli(["backfill", "1", "--dry-run"], w.env);
  assert.equal(preview.code, 0, preview.stderr);
  assert.equal(await readFile(dailyPath, "utf8"), before + after);
  assert.deepEqual(await calls(w.callsPath), []);
  const saved = await runCli(["backfill", "1"], w.env);
  assert.equal(saved.code, 0, saved.stderr);
  const text = await readFile(dailyPath, "utf8");
  assert.ok(text.startsWith(before + "# Projects\n\n## demo-project\n"));
  assert.ok(text.endsWith(after));
});

test("ending setup input early does not overwrite settings", async (t) => {
  const w = await workspace(t);
  const before = await readFile(w.filePath, "utf8");
  const result = await runCli(["init"], w.env, { input: "\n" });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Setup ended early.*settings were not changed/);
  assert.equal(await readFile(w.filePath, "utf8"), before);
});

test("Ctrl+C cancels setup cleanly with no saved settings", { skip: process.platform === "win32" }, async (t) => {
  const w = await workspace(t, { configured: false });
  let interrupted = false;
  const result = await runCli(["init"], w.env, {
    input: null,
    onOutput: (output, child) => {
      if (!interrupted && output.includes("Daily-notes folder")) {
        interrupted = true;
        child.kill("SIGINT");
      }
    },
  });
  assert.equal(result.code, 130, result.stderr);
  assert.match(result.stderr, /Setup cancelled.*settings were not changed/);
  await assert.rejects(readFile(w.filePath), { code: "ENOENT" });
});

test("doctor reports every broken path and missing Pi in one pass", async (t) => {
  const w = await workspace(t);
  const file = path.join(w.root, "not-a-folder");
  await writeFile(file, "keep this");
  await saveSettings({ ...w.settings, cacheDirectory: file, dailyDirectory: file, summaryBackend: "pi", piCommand: path.join(w.root, "missing-pi") }, w.filePath);
  const result = await runCli(["doctor"], w.env);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /FIX   Summary cache/);
  assert.match(result.stderr, /FIX   Daily notes/);
  assert.match(result.stderr, /FIX   Pi/);
  assert.match(result.stderr, /3 things to fix/);
  assert.equal(await readFile(file, "utf8"), "keep this");
});

test("doctor validates missing folders through their parents without creating them or requesting a model", async (t) => {
  const w = await workspace(t);
  const result = await runCli(["doctor"], w.env);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /will be created on a real backfill/);
  const checkLines = result.stdout.split("\n").filter((line) => /^(?:OK    |WARN  |FIX   )/.test(line));
  const detailColumns = checkLines.map((line) => {
    const colon = line.indexOf(":");
    return colon + 1 + line.slice(colon + 1).match(/^ */)[0].length;
  });
  const settingsLine = result.stdout.split("\n").find((line) => line.startsWith("OK    Settings:"));
  const settingsColon = settingsLine.indexOf(":");
  detailColumns.push(settingsColon + 1 + settingsLine.slice(settingsColon + 1).match(/^ */)[0].length);
  assert.equal(new Set(detailColumns).size, 1);
  assert.match(result.stdout, /^OK    Summary cache:/m);
  assert.match(result.stdout, /Checks passed/);
  assert.deepEqual((await calls(w.callsPath)).map((args) => args[0]), ["--version"]);
  await assert.rejects(readdir(w.settings.dailyDirectory), { code: "ENOENT" });
});

test("a dry run reports project, date, output file, and new summaries without calling Pi or writing anything", async (t) => {
  const w = await workspace(t);
  await addSession(w.settings);
  const before = await readFile(w.filePath, "utf8");
  const result = await runCli(["backfill", "1", "--dry-run"], w.env);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Dry run: no model requests, no file changes/);
  assert.match(result.stdout, /\d{4}-\d{2}-\d{2} \d{2}:\d{2} · PREVIEW {4} · demo-project/);
  assert.match(result.stdout, /Daily note: .*Daily Notes/);
  assert.match(result.stdout, /Full summary: .*Sessions.*demo-session\.md/);
  assert.match(result.stdout, /Would create 1 summary, reuse 0, append 1 daily entry/);
  assert.match(result.stdout, /When you're ready: node \.\/bin\/logdig\.js backfill 1/);
  assert.doesNotMatch(result.stdout, /private-value|Make this nicer/);
  assert.deepEqual(await calls(w.callsPath), []);
  assert.equal(await readFile(w.filePath, "utf8"), before);
  await assert.rejects(readdir(w.settings.cacheDirectory), { code: "ENOENT" });
  await assert.rejects(readdir(w.settings.dailyDirectory), { code: "ENOENT" });
});

test("status reports new and logged work blocks without writes or model calls, and keeps saved summaries", async (t) => {
  const w = await workspace(t);
  const date = await addSession(w.settings);
  const missing = await runCli(["status", "1", "--json"], w.env);
  assert.equal(missing.code, 0, missing.stderr);
  const missingReport = JSON.parse(missing.stdout);
  assert.deepEqual(missingReport.totals, {
    scanned: 1, eligible: 1, logged: 0, stale: 0, new: 1, needsSummarizing: 1, skipped: 0, errors: 0,
  });
  assert.equal(missingReport.sessions[0].status, "new");
  assert.equal(missingReport.sessions[0].summaryStatus, "needs-summarizing");
  assert.match(missingReport.sessions[0].blockId, /^[a-f0-9]{64}$/);
  assert.deepEqual(await calls(w.callsPath), []);
  await assert.rejects(readdir(w.settings.cacheDirectory), { code: "ENOENT" });
  await assert.rejects(readdir(w.settings.dailyDirectory), { code: "ENOENT" });

  const saved = await runCli(["backfill", "1"], w.env);
  assert.equal(saved.code, 0, saved.stderr);
  const current = await runCli(["status", "1"], w.env);
  assert.equal(current.code, 0, current.stderr);
  assert.match(current.stdout, /1 work block: 1 logged, 0 stale, 0 new/);
  assert.match(current.stdout, /Everything in this timeframe is current/);

  const sessionPath = path.join(w.settings.sessionDirectory, "demo-session.jsonl");
  const originalSession = await readFile(sessionPath, "utf8");
  const changedTimestamp = Date.now();
  await writeFile(sessionPath, `${originalSession.trimEnd()}\n${JSON.stringify({
    type: "message",
    timestamp: changedTimestamp,
    message: { role: "user", content: "Also record this follow-up." },
  })}\n`);
  const dailyPath = path.join(w.settings.dailyDirectory, `${date}.md`);
  const dailyBefore = await readFile(dailyPath, "utf8");
  const changed = await runCli(["status", "1", "--json"], w.env);
  assert.equal(changed.code, 0, changed.stderr);
  const changedReport = JSON.parse(changed.stdout);
  assert.equal(changedReport.sessions[0].status, "logged");
  assert.equal(changedReport.sessions[0].summaryStatus, "reusable");
  assert.equal(changedReport.totals.needsSummarizing, 0);
  assert.equal(await readFile(dailyPath, "utf8"), dailyBefore);
  assert.equal((await calls(w.callsPath)).length, 1);
  const forced = await runCli(["backfill", "1", "--force"], w.env);
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal((await calls(w.callsPath)).length, 2);
});

test("CLI status reports a new continuation and keeps saved overnight summaries", async (t) => {
  const w = await workspace(t);
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86400_000).toISOString().slice(0, 10);
  await addSession(w.settings, { timestamp: Date.parse(`${yesterday}T22:00:00Z`) });
  assert.equal((await runCli(["backfill", "all"], w.env)).code, 0);
  const dailyPath = path.join(w.settings.dailyDirectory, `${yesterday}.md`);
  const before = await readFile(dailyPath, "utf8");
  const sessionPath = path.join(w.settings.sessionDirectory, "demo-session.jsonl");
  const original = await readFile(sessionPath, "utf8");
  const updated = [
    { type: "message", id: "overnight-result", timestamp: `${today}T02:00:00Z`, message: { role: "assistant", content: "Finished overnight.", stopReason: "stop" } },
    { type: "message", id: "resume", timestamp: `${today}T11:00:00Z`, message: { role: "user", content: "Start the next stage." } },
  ];
  await writeFile(sessionPath, `${original}\n${updated.map(JSON.stringify).join("\n")}\n`);
  const status = await runCli(["status", "1", "--json"], w.env);
  assert.equal(status.code, 0, status.stderr);
  const report = JSON.parse(status.stdout);
  assert.deepEqual(report.sessions.map((block) => [block.date, block.status]), [[yesterday, "logged"], [today, "new"]]);
  assert.equal(new Set(report.sessions.map((block) => block.blockId)).size, 2);
  assert.equal(report.totals.needsSummarizing, 1);
  assert.equal((await calls(w.callsPath)).length, 1);
  assert.equal(await readFile(dailyPath, "utf8"), before);
  assert.equal((await runCli(["backfill", "1"], w.env)).code, 0);
  const logged = await runCli(["status", "1"], w.env);
  assert.match(logged.stdout, /2 work blocks: 2 logged, 0 stale, 0 new/);
  assert.match(logged.stdout, /Summaries: 2 reusable, 0 work blocks need summarizing/);
  const laterDaily = await readFile(path.join(w.settings.dailyDirectory, `${today}.md`), "utf8");
  const continuation = laterDaily.match(/Continues \[\[([a-f0-9]{64})\|previous entry\]\]/)[1];
  await readFile(path.join(w.settings.cacheDirectory, "Entries", `${continuation}.md`));
  const beforeMetadata = await readFile(sessionPath, "utf8");
  await writeFile(sessionPath, `${beforeMetadata}${JSON.stringify({ type: "session_info", timestamp: `${today}T12:00:00Z`, name: "Renamed" })}\n`);
  const unchanged = JSON.parse((await runCli(["status", "1", "--json"], w.env)).stdout);
  assert.equal(unchanged.totals.logged, 2);
  assert.equal(unchanged.totals.needsSummarizing, 0);
  assert.equal((await calls(w.callsPath)).length, 2);
});

test("CLI status and preview expose missing continuation prerequisites without generating or writing summaries", async (t) => {
  const w = await workspace(t);
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86400_000).toISOString().slice(0, 10);
  await addSession(w.settings, { timestamp: Date.parse(`${yesterday}T22:00:00Z`) });
  const sessionPath = path.join(w.settings.sessionDirectory, "demo-session.jsonl");
  const original = await readFile(sessionPath, "utf8");
  await writeFile(sessionPath, `${original}\n${JSON.stringify({ type: "message", id: "resume", timestamp: `${today}T11:00:00Z`, message: { role: "user", content: "Continue." } })}\n`);
  const report = JSON.parse((await runCli(["status", "1", "--json"], w.env)).stdout);
  assert.deepEqual(report.sessions.map((block) => block.prerequisite), [true, false]);
  assert.equal(report.totals.new, 2);
  const status = await runCli(["status", "1"], w.env);
  assert.match(status.stdout, /Includes 1 earlier block needed for continuation links/);
  const preview = await runCli(["backfill", "1", "--dry-run"], w.env);
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /Includes this earlier block to establish the continuation link/);
  assert.match(preview.stdout, /Would create 2 summaries/);
  assert.deepEqual(await calls(w.callsPath), []);
  await assert.rejects(readdir(w.settings.cacheDirectory), { code: "ENOENT" });
  await assert.rejects(readdir(w.settings.dailyDirectory), { code: "ENOENT" });
});

test("skip-today previews and incrementally backfills past work without summarizing ongoing sessions", async (t) => {
  const w = await workspace(t);
  const today = new Date().toISOString().slice(0, 10);
  const day = (offset) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86400_000).toISOString().slice(0, 10);
  for (const [id, offset] of [["oldest", -7], ["outside", -8], ["yesterday", -1], ["multi", -2]]) {
    await addSession(w.settings, { id, timestamp: Date.parse(`${day(offset)}T12:00:00Z`) });
  }
  await addSession(w.settings, { id: "active-today" });
  await addSession(w.settings, { id: "overnight", timestamp: Date.parse(`${day(-1)}T23:00:00Z`) });
  for (const [id, role, time] of [["overnight", "assistant", "00:01"], ["multi", "user", "12:00"]]) {
    const sessionPath = path.join(w.settings.sessionDirectory, `${id}.jsonl`);
    await writeFile(sessionPath, `${await readFile(sessionPath, "utf8")}\n${JSON.stringify({
      type: "message", id: `${id}-today`, timestamp: `${today}T${time}:00Z`, message: { role, content: "Still working today.", stopReason: "stop" },
    })}\n`);
  }
  const status = await runCli(["status", "--skip-today", "7", "--json"], w.env);
  assert.equal(status.code, 0, status.stderr);
  const report = JSON.parse(status.stdout);
  assert.deepEqual(report.timeframe, { kind: "days", days: 7, firstDate: day(-7), lastDate: day(-1), timeZone: "UTC", skipToday: true });
  assert.deepEqual(report.sessions.map((block) => block.sessionId).sort(), ["multi", "oldest", "yesterday"]);
  assert.equal(report.totals.excludedToday, 3);
  const preview = await runCli(["backfill", "7", "--skip-today", "--dry-run"], w.env);
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /last 7 complete days.*skipping today/);
  assert.ok(preview.stdout.includes(`${day(-7)} through ${day(-1)}`));
  assert.match(preview.stdout, /3 work periods excluded because of activity today/);
  assert.match(preview.stdout, /Would create 3 summaries/);
  assert.match(preview.stdout, /When you're ready: .*backfill 7 --skip-today/);
  const all = JSON.parse((await runCli(["status", "all", "--json", "--skip-today"], w.env)).stdout);
  assert.equal(all.timeframe.firstDate, null);
  assert.equal(all.timeframe.lastDate, day(-1));
  assert.equal(all.totals.eligible, 4);
  const yesterday = JSON.parse((await runCli(["status", "1", "--skip-today", "--json"], w.env)).stdout);
  assert.equal(yesterday.timeframe.firstDate, day(-1));
  assert.deepEqual(yesterday.sessions.map((block) => block.sessionId), ["yesterday"]);
  const text = await runCli(["status", "7", "--skip-today"], w.env);
  assert.match(text.stdout, /3 work periods excluded because of activity today/);
  assert.match(text.stdout, /To update the journal: .*backfill 7 --skip-today/);
  assert.deepEqual(await calls(w.callsPath), []);
  await assert.rejects(readdir(w.settings.cacheDirectory), { code: "ENOENT" });
  await assert.rejects(readdir(w.settings.dailyDirectory), { code: "ENOENT" });
  const saved = await runCli(["backfill", "7", "--skip-today"], w.env);
  assert.equal(saved.code, 0, saved.stderr);
  assert.equal((await calls(w.callsPath)).length, 3);
  const wider = await runCli(["backfill", "14", "--skip-today"], w.env);
  assert.equal(wider.code, 0, wider.stderr);
  assert.match(wider.stdout, /1 summary created, 3 reused/);
  assert.equal((await calls(w.callsPath)).length, 4);
  assert.deepEqual((await readdir(path.join(w.settings.cacheDirectory, "Sessions"))).sort(), ["multi.md", "oldest.md", "outside.md", "yesterday.md"]);
  await assert.rejects(readFile(path.join(w.settings.dailyDirectory, `${today}.md`)), { code: "ENOENT" });
  const normal = JSON.parse((await runCli(["status", "7", "--json"], w.env)).stdout);
  assert.equal(normal.timeframe.lastDate, today);
  assert.equal(normal.timeframe.skipToday, undefined);
  assert.ok(normal.sessions.some((block) => block.sessionId === "active-today"));
  assert.ok(normal.sessions.some((block) => block.sessionId === "overnight"));
});

test("skip-today with only current activity makes no model requests or files and preserves the flag in hints", async (t) => {
  const w = await workspace(t);
  await addSession(w.settings);
  const result = await runCli(["backfill", "--skip-today"], w.env);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /last 3 complete days/);
  assert.match(result.stdout, /SKIPPED.*active today/);
  assert.match(result.stdout, /1 work period excluded because of activity today/);
  assert.match(result.stdout, /backfill all --skip-today --dry-run/);
  assert.deepEqual(await calls(w.callsPath), []);
  await assert.rejects(readdir(w.settings.cacheDirectory), { code: "ENOENT" });
  await assert.rejects(readdir(w.settings.dailyDirectory), { code: "ENOENT" });
  for (const command of ["backfill", "status"]) {
    const invalid = await runCli([command, "--skip-today=true"], w.env);
    assert.equal(invalid.code, 1);
    assert.match(invalid.stderr, /Unknown .* argument/);
  }
});

test("status reports malformed history as incomplete JSON and validates its arguments", async (t) => {
  const w = await workspace(t);
  await writeFile(path.join(w.settings.sessionDirectory, "broken.jsonl"), "not json");
  const result = await runCli(["status", "all", "--json"], w.env);
  assert.equal(result.code, 1);
  const report = JSON.parse(result.stdout);
  assert.match(report.warnings[0], /invalid JSON/);
  assert.equal(report.totals.errors, 0);
  for (const args of [["status", "0"], ["status", "1", "2"], ["status", "1", "--unknown"]]) {
    const invalid = await runCli(args, w.env);
    assert.equal(invalid.code, 1, args.join(" "));
    assert.match(invalid.stderr, /Usage: .*status|Unknown status argument/);
  }
  assert.deepEqual(await calls(w.callsPath), []);
});

test("real CLI backfill preserves handwritten notes, gives progress, and repeats without duplicate entries or model calls", async (t) => {
  const w = await workspace(t);
  const date = await addSession(w.settings);
  const dailyPath = path.join(w.settings.dailyDirectory, `${date}.md`);
  const original = "# My day\n\nPersonal writing stays here.\n\n# Log\n\nA handwritten log.\n\n# Tomorrow\n\nDon't lose this.\n";
  await mkdir(w.settings.dailyDirectory, { recursive: true });
  await writeFile(dailyPath, original);
  const first = await runCli(["backfill", "1"], w.env);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /\[1\/1\] \d{4}-\d{2}-\d{2} \d{2}:\d{2} · SAVED {6} · demo-project \(-session\)/);
  assert.match(first.stdout, /^Active \[1\/1\].*SUMMARIZING/m);
  assert.doesNotMatch(first.stdout, /CHECKING|block 1\/1|\x1b/);
  assert.match(first.stdout, /Checked: 1 work block across 1 session\./);
  assert.match(first.stdout, /Finished results wait to print until earlier sessions finish; other sessions keep processing/);
  assert.match(first.stdout, /Saved: 1 summary created/);
  const daily = await readFile(dailyPath, "utf8");
  for (const text of ["Personal writing stays here.", "A handwritten log.", "# Tomorrow\n\nDon't lose this."]) assert.ok(daily.includes(text));
  assert.equal((daily.match(/\[\[[a-f0-9]{64}\|/g) || []).length, 1);
  const entryId = daily.match(/\[\[([a-f0-9]{64})\|/)[1];
  const snapshot = await readFile(path.join(w.settings.cacheDirectory, "Entries", `${entryId}.md`), "utf8");
  const cache = await readFile(path.join(w.settings.cacheDirectory, "Sessions", "demo-session.md"), "utf8");
  for (const heading of ["# Small", "# Medium", "# Large"]) assert.ok(cache.includes(heading));
  assert.match(cache, /^logUsage: "\$0\.03 ⚡450 ↑120 ↓30 · \d+s"$/m);
  assert.equal(snapshot, cache);
  const second = await runCli(["backfill", "1"], w.env);
  assert.equal(second.code, 0, second.stderr);
  assert.match(second.stdout, /0 summaries created, 1 reused.*1 already present/);
  const preview = await runCli(["backfill", "1", "--dry-run"], w.env);
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /Would create 0 summaries, reuse 1, append 0 daily entries; 1 already present/);
  assert.equal(await readFile(dailyPath, "utf8"), daily);
  assert.equal(await readFile(path.join(w.settings.cacheDirectory, "Sessions", "demo-session.md"), "utf8"), cache);
  assert.equal(await readFile(path.join(w.settings.cacheDirectory, "Entries", `${entryId}.md`), "utf8"), snapshot);
  assert.equal((await calls(w.callsPath)).length, 1);
});

test("CLI backfill progress distinguishes skipped sessions from work blocks without redundant checking lines", async (t) => {
  const w = await workspace(t);
  await addSession(w.settings, { id: "outside-range", timestamp: Date.now() - 5 * 86400000 });
  await addSession(w.settings, { id: "in-range" });

  const result = await runCli(["backfill", "1", "--dry-run"], w.env);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^\[1\/2\] \d{4}-\d{2}-\d{2} \d{2}:\d{2} · SKIPPED {4} · demo-project \(de-range\): outside date range$/m);
  assert.match(result.stdout, /^\[2\/2\] \d{4}-\d{2}-\d{2} \d{2}:\d{2} · PREVIEW {4} · demo-project \(in-range\)$/m);
  assert.doesNotMatch(result.stdout, /CHECKING/);
  assert.match(result.stdout, /Checked: 1 work block across 1 session\./);
});

test("parallel CLI progress identifies same-time sessions and continuation blocks without duplicate processing", async (t) => {
  const w = await workspace(t);
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86400_000).toISOString().slice(0, 10);
  for (const id of ["session-11111111", "session-22222222"]) {
    await addSession(w.settings, { id, timestamp: Date.parse(`${yesterday}T12:00:00Z`) });
    const sessionPath = path.join(w.settings.sessionDirectory, `${id}.jsonl`);
    const original = await readFile(sessionPath, "utf8");
    await writeFile(sessionPath, `${original}\n${JSON.stringify({
      type: "message", id: `${id}-resume`, timestamp: `${today}T12:00:00Z`,
      message: { role: "user", content: "Continue the next work block." },
    })}\n`);
    // Discovery must not schedule a copied session file as another session.
    await writeFile(path.join(w.settings.sessionDirectory, `${id}-copy.jsonl`), await readFile(sessionPath, "utf8"));
  }
  const first = await runCli(["backfill", "1"], w.env);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /Found 2 saved sessions/);
  assert.match(first.stdout, /Results are shown in session order/);
  assert.match(first.stdout, /Checked: 4 work blocks across 2 sessions\./);
  assert.equal((await calls(w.callsPath)).length, 4);
  const lines = first.stdout.split("\n").filter((line) => /^\[\d+\/\d+\]/.test(line));
  assert.equal(lines.length, 4);
  assert.deepEqual(lines.map((line) => line.slice(0, 5)), ["[1/2]", "[1/2]", "[2/2]", "[2/2]"]);
  assert.doesNotMatch(first.stdout, /block \d+\/\d+|CHECKING|\x1b/);
  assert.equal(first.stdout.split("\n").filter((line) => line.startsWith("Active ")).length, 4);
  for (const [index, id] of [[1, "11111111"], [2, "22222222"]]) {
    const sessionLines = lines.filter((line) => line.startsWith(`[${index}/2]`));
    assert.equal(sessionLines.length, 2);
    assert.ok(sessionLines.every((line) => line.includes(`SAVED       · demo-project (${id})`)));
    assert.ok(sessionLines[0].includes(yesterday) && sessionLines[0].endsWith(" · prerequisite"));
    assert.ok(sessionLines[1].includes(today) && !sessionLines[1].includes(" · prerequisite"));
  }
  const repeated = await runCli(["backfill", "1"], w.env);
  assert.equal(repeated.code, 0, repeated.stderr);
  assert.equal((await calls(w.callsPath)).length, 4);
  assert.doesNotMatch(repeated.stdout, /SUMMARIZING|CHECKING/);
  assert.match(repeated.stdout, /Checked: 2 work blocks across 2 sessions\./);
  assert.equal(repeated.stdout.split("\n").filter((line) => /^\[\d+\/\d+\].* · CURRENT {4} · /.test(line)).length, 2);
});

test("CLI results stay ordered and columns aligned when later sessions finish first", async (t) => {
  const w = await workspace(t);
  const started = Date.now() - 60_000;
  for (let index = 1; index <= 12; index++) {
    const id = `ordered-${String(index).padStart(2, "0")}`;
    await addSession(w.settings, { id, timestamp: started + index * 1_000 });
    const sessionPath = path.join(w.settings.sessionDirectory, `${id}.jsonl`);
    if (index === 1) {
      await writeFile(sessionPath, (await readFile(sessionPath, "utf8")).replace("Make this nicer.", "Wait for later sessions."));
    } else if (index === 12) {
      await writeFile(sessionPath, JSON.stringify({ type: "session", version: 3, id, timestamp: new Date(started + index * 1_000).toISOString() }));
    }
  }
  const result = await runCli(["backfill", "all"], {
    ...w.env, LOGDIG_TEST_ORDERING_GATE: path.join(w.root, "later-finished"),
  });
  assert.equal(result.code, 0, result.stderr);
  const lines = result.stdout.split("\n").filter((line) => /^\[\d+\/\d+\]/.test(line));
  assert.equal(lines.length, 12);
  assert.deepEqual(lines.map((line) => line.slice(0, 7)), Array.from({ length: 12 }, (_, index) => `[${String(index + 1).padStart(2, "0")}/12]`));
  assert.equal(new Set(lines.map((line) => line.indexOf(" · "))).size, 1);
  assert.equal(new Set(lines.map((line) => line.lastIndexOf(" · "))).size, 1);
  assert.match(lines.at(-1), /SKIPPED {4} · session \(dered-12\): no journalable events$/);
  assert.equal((await calls(w.callsPath)).length, 11);
});

test("redirected CLI reports active summarization before the model finishes", async (t) => {
  const w = await workspace(t);
  await addSession(w.settings);
  const sessionPath = path.join(w.settings.sessionDirectory, "demo-session.jsonl");
  await writeFile(sessionPath, (await readFile(sessionPath, "utf8")).replace("Make this nicer.", "Wait for later sessions."));
  const gate = path.join(w.root, "release-model");
  let release;
  const result = await runCli(["backfill", "all"], { ...w.env, LOGDIG_TEST_ORDERING_GATE: gate }, {
    onOutput: (stdout) => {
      if (release || !stdout.includes("Active [1/1]")) return;
      assert.match(stdout, /SUMMARIZING/);
      assert.doesNotMatch(stdout, / · SAVED/);
      release = writeFile(gate, "released after progress");
    },
  });
  assert.ok(release, "the live activity must be visible before the model can finish");
  await release;
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Active \[1\/1\].*SUMMARIZING.*\n\[1\/1\].*SAVED/);
  assert.doesNotMatch(result.stdout, /\x1b/);
});

test("CLI backfill keeps a saved row until --force updates it, and keeps a hand-edited blurb", async (t) => {
  const w = await workspace(t);
  const date = await addSession(w.settings);
  const first = await runCli(["backfill", "1"], w.env);
  assert.equal(first.code, 0, first.stderr);
  const dailyPath = path.join(w.settings.dailyDirectory, `${date}.md`);
  const initialDaily = await readFile(dailyPath, "utf8");
  const firstId = initialDaily.match(/\[\[([a-f0-9]{64})\|/)[1];
  const firstSnapshotPath = path.join(w.settings.cacheDirectory, "Entries", `${firstId}.md`);
  const firstSnapshot = await readFile(firstSnapshotPath, "utf8");
  await writeFile(dailyPath, initialDaily.replace("Improved the demo and verified its tests.", "My edited summary."));

  const sessionPath = path.join(w.settings.sessionDirectory, "demo-session.jsonl");
  const followup = JSON.stringify({
    type: "message",
    timestamp: Date.now(),
    message: { role: "user", content: "Add a follow-up to this same session." },
  });
  await writeFile(sessionPath, `${(await readFile(sessionPath, "utf8")).trimEnd()}\n${followup}\n`);
  const kept = await runCli(["backfill", "1"], w.env);
  assert.equal(kept.code, 0, kept.stderr);
  assert.match(kept.stdout, /updated 0 entries/);
  assert.match(await readFile(dailyPath, "utf8"), /My edited summary\./);
  assert.equal((await calls(w.callsPath)).length, 1);
  const updated = await runCli(["backfill", "1", "--force"], w.env);
  assert.equal(updated.code, 0, updated.stderr);
  assert.match(updated.stdout, /updated 1 entry/);
  const daily = await readFile(dailyPath, "utf8");
  const ids = [...daily.matchAll(/\[\[([a-f0-9]{64})\|\d{2}:\d{2}\]\]/g)].map((match) => match[1]);
  assert.equal(ids.length, 1);
  assert.notEqual(ids[0], firstId);
  assert.match(daily, /My edited summary\./);
  assert.equal(await readFile(firstSnapshotPath, "utf8"), firstSnapshot);
  assert.equal((await calls(w.callsPath)).length, 2);
});

test("model failure is visible, exits nonzero, and explains how to retry without touching daily notes", async (t) => {
  const w = await workspace(t);
  await addSession(w.settings);
  const result = await runCli(["backfill", "1"], { ...w.env, LOGDIG_TEST_MODEL_ERROR: "1" });
  assert.equal(result.code, 1);
  assert.match(result.stdout, /^\[1\/1\].* · FAILED {5} · demo-project \(-session\): /m);
  assert.match(result.stderr, /\/login/);
  assert.match(result.stderr, /rerun the same command to retry/);
  await assert.rejects(readdir(w.settings.dailyDirectory), { code: "ENOENT" });
});

test("empty history is reassuring, while missing or corrupt history reports a failure", async (t) => {
  const w = await workspace(t);
  const empty = await runCli(["backfill", "1", "--dry-run"], w.env);
  assert.equal(empty.code, 0, empty.stderr);
  assert.match(empty.stdout, /No saved sessions found/);
  await writeFile(path.join(w.settings.sessionDirectory, "broken.jsonl"), "not json");
  const corrupt = await runCli(["backfill", "1", "--dry-run"], w.env);
  assert.equal(corrupt.code, 1);
  assert.match(corrupt.stderr, /invalid JSON/);
  await rm(w.settings.sessionDirectory, { recursive: true });
  const missing = await runCli(["backfill", "1", "--dry-run"], w.env);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /history folder not found/);
  assert.deepEqual(await calls(w.callsPath), []);
});

test("an out-of-range session never makes a model request and explains how to widen the preview", async (t) => {
  const w = await workspace(t);
  await addSession(w.settings, { timestamp: Date.now() - 7 * 86400_000 });
  const result = await runCli(["backfill", "1", "--dry-run"], w.env);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /1 session skipped/);
  assert.match(result.stdout, /Nothing to journal in this range/);
  assert.deepEqual(await calls(w.callsPath), []);
});

test("backfill validates empty model options and strict day counts, and other commands reject accidental arguments", async (t) => {
  const w = await workspace(t);
  for (const args of [["backfill", "--model="], ["backfill", "--model", "--dry-run"], ["backfill", "0x10"], ["backfill", "1e2"], ["backfill", "--dr-run"], ["init", "unexpected"]]) {
    const result = await runCli(args, w.env);
    assert.equal(result.code, 1, args.join(" "));
    assert.match(result.stderr, /provider\/model|Choose 1 to 3650|Unknown backfill argument|does not accept arguments/);
  }
  assert.deepEqual(await calls(w.callsPath), []);
});

test("CLI thinking overrides are validated, previewed, passed to Pi, and do not change saved settings", async (t) => {
  const w = await workspace(t);
  await addSession(w.settings);
  await saveSettings({ ...w.settings, thinkingLevel: "high" }, w.filePath);
  for (const args of [["--thinking="], ["--thinking"], ["--thinking", "--dry-run"], ["--thinking", "ultra"]]) {
    const invalid = await runCli(["backfill", "1", ...args], w.env);
    assert.equal(invalid.code, 1, args.join(" "));
    assert.match(invalid.stderr, /thinkingLevel|--thinking requires/);
  }
  const preview = await runCli(["backfill", "1", "--dry-run", "--model", "test/other", "--thinking", "MAX"], w.env);
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /Model: test\/other/);
  assert.match(preview.stdout, /Thinking: max/);
  assert.match(preview.stdout, /When you're ready: .* --model test\/other --thinking max/);
  assert.deepEqual(await calls(w.callsPath), []);
  const actual = await runCli(["backfill", "1", "--model=test/other", "--thinking=max"], w.env);
  assert.equal(actual.code, 0, actual.stderr);
  const [args] = await calls(w.callsPath);
  assert.equal(args[args.indexOf("--model") + 1], "test/other");
  assert.equal(args[args.indexOf("--thinking") + 1], "max");
  const saved = await loadSettings({ filePath: w.filePath, env: {} });
  assert.equal(saved.model, "test/fake");
  assert.equal(saved.thinkingLevel, "high");
});

test("thinking settings keep saved summaries, affect previews and forced rewrites, and can be cleared for one run", async (t) => {
  const w = await workspace(t);
  await addSession(w.settings);
  assert.equal((await runCli(["backfill", "1"], w.env)).code, 0);
  await saveSettings({ ...w.settings, thinkingLevel: "max" }, w.filePath);
  const report = JSON.parse((await runCli(["status", "1", "--json"], w.env)).stdout);
  assert.equal(report.totals.logged, 1);
  assert.equal(report.totals.needsSummarizing, 0);
  const preview = await runCli(["backfill", "1", "--dry-run"], w.env);
  assert.match(preview.stdout, /Thinking: max/);
  assert.match(preview.stdout, /Would create 0 summaries, reuse 1/);
  const forced = await runCli(["backfill", "1", "--dry-run", "--force"], w.env);
  assert.match(forced.stdout, /Would create 1 summary, reuse 0/);
  const cleared = await runCli(["backfill", "1", "--dry-run", "--thinking", "default"], w.env);
  assert.match(cleared.stdout, /Thinking: Pi startup default/);
  assert.match(cleared.stdout, /Would create 0 summaries, reuse 1/);
  assert.match(cleared.stdout, /When you're ready: .* --thinking default/);
  const actual = await runCli(["backfill", "1", "--force", "--thinking=default", "--model=test/other"], w.env);
  assert.equal(actual.code, 0, actual.stderr);
  assert.equal((await calls(w.callsPath))[1].includes("--thinking"), false);
  const env = { ...w.env, PI_JOURNAL_THINKING: "off" };
  const config = await runCli(["config"], env);
  assert.match(config.stdout, /"thinkingLevel": "off"/);
  assert.match(config.stdout, /Environment overrides: PI_JOURNAL_THINKING/);
  const doctor = await runCli(["doctor"], env);
  assert.match(doctor.stdout, /Thinking: off/);
  const overridden = await runCli(["backfill", "1", "--force"], env);
  assert.equal(overridden.code, 0, overridden.stderr);
  const args = (await calls(w.callsPath)).at(-1);
  assert.equal(args[args.indexOf("--thinking") + 1], "off");
  const repeated = await runCli(["backfill", "1"], env);
  assert.match(repeated.stdout, /0 summaries created, 1 reused/);
  assert.equal((await loadSettings({ filePath: w.filePath, env: {} })).thinkingLevel, "max");
});

test("--agent picks Pi or Claude Code for one run, checks the model and thinking against it, and keeps saved settings", async (t) => {
  const w = await workspace(t);
  await addSession(w.settings);
  const before = await readFile(w.filePath, "utf8");
  const claude = await runCli(["backfill", "1", "--dry-run", "--agent", "claude", "--model", "haiku"], w.env);
  assert.equal(claude.code, 0, claude.stderr);
  assert.match(claude.stdout, /Agent: Claude Code \(from --agent\)/);
  assert.match(claude.stdout, /Model: haiku/);
  assert.match(claude.stdout, /When you're ready: .* --agent claude --model haiku/);
  const wrongModel = await runCli(["backfill", "1", "--dry-run", "--agent", "pi", "--model", "haiku"], w.env);
  assert.equal(wrongModel.code, 1);
  assert.match(wrongModel.stderr, /model must use provider\/model format/);
  const wrongThinking = await runCli(["backfill", "1", "--dry-run", "--agent=claude", "--model=haiku", "--thinking", "off"], w.env);
  assert.equal(wrongThinking.code, 1);
  assert.match(wrongThinking.stderr, /With Claude Code, thinkingLevel must be/);
  const codex = await runCli(["backfill", "1", "--dry-run", "--agent", "codex", "--model", "gpt-5.4"], w.env);
  assert.equal(codex.code, 0, codex.stderr);
  assert.match(codex.stdout, /Agent: Codex \(from --agent\)/);
  const agy = await runCli(["backfill", "1", "--dry-run", "--agent", "agy", "--model", "gemini-4-neon"], w.env);
  assert.equal(agy.code, 0, agy.stderr);
  assert.match(agy.stdout, /Agent: Agy \(from --agent\)/);
  const unknown = await runCli(["backfill", "1", "--dry-run", "--agent", "unknown"], w.env);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /--agent requires auto, pi, claude, codex, or agy/);
  assert.equal(await readFile(w.filePath, "utf8"), before);
  assert.deepEqual(await calls(w.callsPath), []);
});

test("saved concurrency is shown by config and backfill without changing settings", async (t) => {
  const w = await workspace(t);
  await addSession(w.settings);
  await saveSettings({ ...w.settings, concurrency: 2 }, w.filePath);
  const before = await readFile(w.filePath, "utf8");
  const config = await runCli(["config"], w.env);
  assert.equal(config.code, 0, config.stderr);
  assert.match(config.stdout, /"concurrency": 2/);
  const preview = await runCli(["backfill", "1", "--dry-run"], w.env);
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /Parallel sessions: 2/);
  assert.equal(await readFile(w.filePath, "utf8"), before);
  assert.deepEqual(await calls(w.callsPath), []);
  await assert.rejects(readdir(w.settings.dailyDirectory), { code: "ENOENT" });
});

test("setup can clear a saved thinking override without changing the selected model", async (t) => {
  const w = await workspace(t);
  await saveSettings({ ...w.settings, thinkingLevel: "max" }, w.filePath);
  // Summaries default to auto, so setup also asks for Claude Code, Codex, and Agy commands.
  const input = ["", "", "", "", "", "", "", "yes", "", "", "", "", "", "", "default", "", "no", "no", "yes"].join("\n") + "\n";
  const result = await runCli(["init"], w.env, { input });
  assert.equal(result.code, 0, result.stderr);
  const saved = await loadSettings({ filePath: w.filePath, env: {} });
  assert.equal(saved.thinkingLevel, undefined);
  assert.equal(saved.model, "test/fake");
  assert.deepEqual(await calls(w.callsPath), []);
});

test("--model default clears a configured override for one run and keeps the correct ready-to-run hint", async (t) => {
  const w = await workspace(t);
  await addSession(w.settings);
  const preview = await runCli(["backfill", "1", "--dry-run", "--model", "default"], w.env);
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /Model: Pi startup default/);
  assert.match(preview.stdout, /When you're ready: node \.\/bin\/logdig\.js backfill 1 --model default/);
  const actual = await runCli(["backfill", "1", "--model=default"], w.env);
  assert.equal(actual.code, 0, actual.stderr);
  assert.ok(!(await calls(w.callsPath))[0].includes("--model"));
  assert.equal((await loadSettings({ filePath: w.filePath, env: {} })).model, "test/fake");
});
