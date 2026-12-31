import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { enrichSessionNote, formatUsage, inspectSessionSummary, JOURNAL_SYSTEM_PROMPT, parseSessionNote, renderSessionNote, saveSessionSummary, summarizeSession } from "../src/journal.js";

const session = {
  header: { id: "01-session", cwd: "/work/demo" },
  project: "demo",
  date: "2026-09-27",
  time: "10:25",
  timezone: "America/New_York",
  sourceFingerprint: "source-123",
  events: [],
};
const summary = {
  small: "Fixed the parser test and confirmed the suite passes.",
  medium: "## Goal\nFix the parser test.\n\n## Progress\nUpdated the parser.\n\n## Status\nDone, tests passed.",
  large: "2026-09-27 09:10 Started with a failing parser test.\n\n2026-09-27 10:25 The test passed after the fix.",
};

test("session cache stores all three layers and round-trips its metadata", () => {
  const markdown = renderSessionNote(session, summary, "cache-123", "test/fake");
  const parsed = parseSessionNote(markdown);

  assert.equal(parsed.date, "2026-09-27");
  assert.equal(parsed.time, "10:25");
  assert.equal(parsed.sessionId, "01-session");
  assert.equal(parsed.project, "demo");
  assert.equal(parsed.model, "test/fake");
  assert.equal(parsed.sourceFingerprint, "source-123");
  assert.equal(parsed.cacheFingerprint, "cache-123");
  assert.equal(parsed.summaryVersion, "work-block-layers-v5");
  assert.deepEqual(parsed.summary, summary);
  assert.match(markdown, /^# Small/m);
  assert.match(markdown, /^# Medium/m);
  assert.match(markdown, /^# Large/m);
});

test("session and LogDig usage render as separate compact frontmatter strings", () => {
  const withUsage = {
    ...session,
    header: { ...session.header, timestamp: "2026-09-27T12:00:00Z" },
    entries: [{ type: "message", timestamp: "2026-09-27T12:01:25Z", message: { role: "assistant", usage: {
      input: 164000, output: 33000, cacheRead: 4800000, cacheWrite: 1000, cost: { total: 1.13 },
    } } }],
  };
  const logMetrics = { costUsd: 0.023, cacheReadTokens: 3000, inputTokens: 1200, outputTokens: 200, durationSeconds: 11 };
  const markdown = renderSessionNote(withUsage, summary, "cache-123", "test/fake", logMetrics);
  const note = parseSessionNote(markdown);
  assert.equal(note.sessionUsage, "$1.13 ⚡4.8M ↑164k ↓33k · 1m 25s");
  assert.equal(note.logUsage, "$0.02 ⚡3k ↑1.2k ↓200 · 11s");
  assert.equal(note.costUsd, undefined);
  assert.deepEqual(note.summary, summary);
  assert.equal(formatUsage({ costUsd: 3.73, cacheReadTokens: 12200000, inputTokens: 747000, outputTokens: 62000 }), "$3.73 ⚡12.2M ↑747k ↓62k");
  assert.equal(formatUsage({ costUsd: 0.0001, durationSeconds: 2 }), "$0.0001 · 2s");
  const oldNote = renderSessionNote(session, summary, "cache-123", "test/fake")
    .replace("model: \"test/fake\"", "model: \"test/fake\"\ncostUsd: 1.13\ncacheReadTokens: 4800000\ninputTokens: 164000\noutputTokens: 33000\ndurationSeconds: 85");
  const enriched = enrichSessionNote(oldNote, session.sourceFingerprint, {});
  assert.equal(parseSessionNote(enriched).sessionUsage, "$1.13 ⚡4.8M ↑164k ↓33k · 1m 25s");
  assert.equal(parseSessionNote(enriched).costUsd, undefined);
  assert.deepEqual(parseSessionNote(enriched).summary, summary);
  assert.equal(enrichSessionNote(enriched, session.sourceFingerprint, {}), enriched);
  assert.equal(enrichSessionNote(oldNote, "different source", {}), oldNote);
});

test("generated frontmatter appends an explicit thinking level to the model label", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "logdig-thinking-frontmatter-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const modelClient = {
    modelLabel: "test/fake",
    cachePolicy: { model: "test/fake", thinkingLevel: "high" },
    complete: async () => JSON.stringify(summary),
  };

  const result = await saveSessionSummary(modelClient, root, session);
  const note = parseSessionNote(await readFile(result.sessionPath, "utf8"));
  assert.equal(note.model, "test/fake:high");
});

test("large session evidence is summarized in bounded chunks before final layers", async (t) => {
  let calls = 0;
  const modelClient = {
    modelLabel: "test/fake",
    complete: async (prompt) => {
      calls++;
      const result = prompt.includes("Extract a compact factual timeline")
        ? { timeline: "- [2026-09-27 09:00] Reviewed work and recorded the result." }
        : summary;
      return { stopReason: "stop", content: [{ type: "text", text: JSON.stringify(result) }], usage: {
        input: 100, output: 20, cacheRead: 400, cacheWrite: 0, cost: { total: 0.01 },
      } };
    },
  };
  const longSession = {
    ...session,
    events: Array.from({ length: 24 }, (_, index) => ({
      date: "2026-09-27",
      time: `09:${String(index).padStart(2, "0")}`,
      project: "demo",
      sessionId: "session-large",
      kind: "user intent",
      text: `${index}: ${"detailed session evidence ".repeat(50)}`,
    })),
  };

  const root = await mkdtemp(path.join(os.tmpdir(), "logdig-chunk-usage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const result = await saveSessionSummary(modelClient, root, longSession);
  assert.deepEqual(result.summary, summary);
  assert.ok(calls > 2, `expected chunk calls plus a final call, got ${calls}`);
  const note = parseSessionNote(await readFile(result.sessionPath, "utf8"));
  assert.ok(note.logUsage.startsWith(`${formatUsage({ costUsd: calls * 0.01, cacheReadTokens: 400 * calls, inputTokens: 100 * calls, outputTokens: 20 * calls })} · `));
  await saveSessionSummary(modelClient, root, longSession);
  assert.ok(calls > 2);
  assert.equal(parseSessionNote(await readFile(result.sessionPath, "utf8")).logUsage, note.logUsage);
});

test("timeline chunks run in parallel up to concurrency and preserve chunk order", async () => {
  const events = ["chunk-a", "chunk-b", "chunk-c"].map((label, index) => ({
    date: session.date,
    time: `10:0${index}`,
    project: session.project,
    sessionId: session.header.id,
    kind: "assistant outcome",
    text: `${label} ${"evidence ".repeat(1800)}`,
  }));
  let active = 0;
  let peak = 0;
  let finalPrompt = "";
  const modelClient = {
    complete: async (prompt) => {
      if (!prompt.includes("Extract a compact factual timeline")) {
        finalPrompt = prompt;
        return JSON.stringify(summary);
      }
      peak = Math.max(peak, ++active);
      const label = prompt.match(/chunk-[a-c]/)[0];
      await new Promise((resolve) => setTimeout(resolve, label === "chunk-a" ? 30 : 5));
      active--;
      return JSON.stringify({ timeline: `timeline:${label}` });
    },
  };

  const result = await summarizeSession(modelClient, { ...session, events }, undefined, { concurrency: 2 });
  assert.deepEqual(result, summary);
  assert.equal(peak, 2);
  assert.ok(finalPrompt.indexOf("timeline:chunk-a") < finalPrompt.indexOf("timeline:chunk-b"));
  assert.ok(finalPrompt.indexOf("timeline:chunk-b") < finalPrompt.indexOf("timeline:chunk-c"));
});

test("malformed model JSON is retried once and both attempts contribute usage", async () => {
  const prompts = [];
  const usages = [];
  const usage = { input: 10, output: 2 };
  const modelClient = { complete: async (prompt) => {
    prompts.push(prompt);
    return {
      text: prompts.length === 1 ? '{"small":"partial",}' : JSON.stringify(summary),
      usage,
    };
  } };

  const result = await summarizeSession(modelClient, {
    ...session,
    events: [{ date: session.date, time: session.time, project: session.project, sessionId: session.header.id, kind: "user intent", text: "Fix a parser." }],
  }, (entry) => usages.push(entry));

  assert.deepEqual(result, summary);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /previous reply could not be used/);
  assert.equal(usages.length, 2, "the failed response may still be billable");
});

test("valid JSON missing required summary fields is retried", async () => {
  const prompts = [];
  const modelClient = { complete: async (prompt) => {
    prompts.push(prompt);
    return prompts.length === 1
      ? JSON.stringify({ small: "Partial summary." })
      : JSON.stringify(summary);
  } };

  const result = await summarizeSession(modelClient, {
    ...session,
    events: [{ date: session.date, time: session.time, project: session.project, sessionId: session.header.id, kind: "user intent", text: "Fix a parser." }],
  });

  assert.deepEqual(result, summary);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /missing the 'medium' summary/);
});

test("a Pi length stop retries incomplete JSON with a useful correction", async () => {
  const prompts = [];
  const modelClient = { complete: async (prompt) => {
    prompts.push(prompt);
    return prompts.length === 1
      ? { text: '{"small":', stopReason: "length" }
      : { text: JSON.stringify(summary), stopReason: "stop" };
  } };

  const result = await summarizeSession(modelClient, {
    ...session,
    events: [{ date: session.date, time: session.time, project: session.project, sessionId: session.header.id, kind: "user intent", text: "Fix a parser." }],
  });

  assert.deepEqual(result, summary);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /stopReason=length/);
});

test("a bad timeline chunk is retried without repeating earlier successful chunks", async () => {
  const prompts = [];
  let timelineCalls = 0;
  const events = ["first", "second"].map((label, index) => ({
    date: session.date,
    time: `10:0${index}`,
    project: session.project,
    sessionId: session.header.id,
    kind: "assistant outcome",
    text: `${label} ${"evidence ".repeat(1100)}`,
  }));
  const modelClient = { complete: async (prompt) => {
    prompts.push(prompt);
    if (!prompt.includes("Extract a compact factual timeline")) return JSON.stringify(summary);
    timelineCalls++;
    if (timelineCalls === 2) return "{broken JSON,}";
    return JSON.stringify({ timeline: "10:00 Reviewed the evidence." });
  } };

  const result = await summarizeSession(modelClient, { ...session, events });

  assert.deepEqual(result, summary);
  assert.equal(prompts.length, 4, "two chunks, one retry, then the final summary");
  assert.equal(timelineCalls, 3);
  assert.match(prompts[0], /first/);
  assert.match(prompts[1], /second/);
  assert.doesNotMatch(prompts[1], /first evidence/);
  assert.match(prompts[2], /previous reply could not be used/);
  assert.match(prompts[2], /second/);
});

test("JSON extraction tolerates prose, unrelated braces, and braces inside JSON strings", async () => {
  const wrapped = `Preamble {}. ${JSON.stringify({ ...summary, small: 'Found {the issue} and quoted "text".' })} trailing prose.`;
  const result = await summarizeSession({ complete: async () => wrapped }, {
    ...session,
    events: [{ date: session.date, time: session.time, project: session.project, sessionId: session.header.id, kind: "user intent", text: "Fix a parser." }],
  });

  assert.equal(result.small, 'Found {the issue} and quoted "text".');
});

test("final prompt requests natural subject-light wording and current-block dates without importing background dates", async () => {
  let prompt;
  await summarizeSession({ complete: async (value) => { prompt = value; return JSON.stringify(summary); } }, {
    ...session,
    context: [{ date: "2026-09-25", text: "Earlier implementation and checks." }],
    events: [{ date: "2026-09-27", time: "10:25", project: "demo", sessionId: "01-session", kind: "assistant outcome", text: "Checks reported passing." }],
  });
  assert.match(prompt, /natural, informal journal voice/);
  assert.match(prompt, /do not force first-person language or start every entry with I/);
  assert.match(prompt, /'Added Claude session discovery\.' rather than 'I added Claude session discovery\.'/);
  assert.match(prompt, /Use 'I' or 'we' only when they improve clarity/);
  assert.match(prompt, /use 'we' only for genuine collaboration/);
  assert.match(prompt, /Do not phrase completed work as commands/);
  assert.match(prompt, /Known local work-block dates: 2026-09-27\./);
  assert.doesNotMatch(prompt, /Known local work-block dates:.*2026-09-25/);
  assert.match(prompt, /completed commits versus edits still awaiting commit/);
  assert.match(prompt, /running tests is not editing test files/);
  assert.match(prompt, /In medium and large, when success is supported only by an assistant conclusion, briefly attribute it as reported/);
  assert.match(prompt, /small: what came out of this block/);
  assert.match(prompt, /Leave the process out of small/);
  assert.match(prompt, /Never present a proposal or unfinished work as done/);
  assert.match(prompt, /Avoid repetitive hedging/);
});

test("chunked prompts preserve date changes even if the model digest loses dates", async () => {
  const prompts = [];
  const events = Array.from({ length: 24 }, (_, index) => ({
    date: index < 12 ? "2026-09-27" : "2026-09-28", time: index < 12 ? "23:50" : "00:10",
    project: "demo", sessionId: "overnight", kind: "assistant outcome", text: "Detailed evidence. ".repeat(100),
  }));
  await summarizeSession({ complete: async (prompt) => {
    prompts.push(prompt);
    return JSON.stringify(prompt.includes("Extract a compact factual timeline") ? { timeline: "23:50 Work started; 00:10 tests reported passing." } : summary);
  } }, { ...session, events });
  assert.ok(prompts.length > 2);
  for (const prompt of prompts.slice(0, -1)) {
    assert.match(prompt, /YYYY-MM-DD HH:mm/);
    assert.match(prompt, /Retain the source date on each bullet/);
    assert.match(prompt, /completed commits versus edits awaiting commit/);
  }
  assert.match(prompts.at(-1), /do not force first-person language or start every entry with I/);
  assert.match(prompts.at(-1), /'Added Claude session discovery\.' rather than 'I added Claude session discovery\.'/);
  assert.match(prompts.at(-1), /Known local work-block dates: 2026-09-27, 2026-09-28\./);
  assert.match(prompts.at(-1), /attached to the action or result they record/);
});

test("prompt and format version changes keep existing summaries until a forced rewrite asks for them", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "logdig-prompt-version-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const client = { cachePolicy: { model: "Pi default" }, complete: async () => JSON.stringify(summary) };
  const current = await saveSessionSummary(client, root, session);
  // A note written by an older LogDig: different version, different cache key, same evidence and settings.
  const oldFingerprint = createHash("sha256").update(JSON.stringify([
    "work-block-layers-v3", JOURNAL_SYSTEM_PROMPT, 16000, current.sourceFingerprint, [["model", "Pi default"]],
  ])).digest("hex");
  const markdown = (await readFile(current.sessionPath, "utf8"))
    .replace(`cacheFingerprint: "${current.cacheFingerprint}"`, `cacheFingerprint: "${oldFingerprint}"`)
    .replace('summaryVersion: "work-block-layers-v5"', 'summaryVersion: "work-block-layers-v3"');
  await writeFile(current.sessionPath, markdown);

  const inspected = await inspectSessionSummary(client, root, session);
  assert.equal(inspected.reused, true, "an upgrade alone must not regenerate the summary");
  assert.equal(inspected.summary.small, summary.small);
  assert.equal(inspected.cacheFingerprint, oldFingerprint, "the note keeps its entry identity");

  const forced = await inspectSessionSummary(client, root, session, { force: true });
  assert.equal(forced.reused, false, "--force regenerates even when the note is current");
});

test("saved notes survive model and thinking changes, and only a forced rewrite regenerates them", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "logdig-legacy-note-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const client = { cachePolicy: { model: "Pi default" }, modelLabel: "Pi startup default", complete: async () => JSON.stringify(summary) };
  const current = await saveSessionSummary(client, root, session);
  assert.equal((await inspectSessionSummary(client, root, session)).reused, true);
  const withThinking = { ...client, cachePolicy: { model: "Pi default", thinkingLevel: "high" } };
  const kept = await inspectSessionSummary(withThinking, root, session);
  assert.equal(kept.reused, true, "a thinking change keeps the saved note");
  assert.equal(kept.cacheFingerprint, current.cacheFingerprint);
  assert.equal((await inspectSessionSummary(withThinking, root, session, { force: true })).reused, false);
});

test("changed session evidence keeps the saved summary until a forced rewrite", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "logdig-evidence-note-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const client = { cachePolicy: { model: "Pi default" }, complete: async () => JSON.stringify(summary) };
  await saveSessionSummary(client, root, session);
  const grown = {
    ...session,
    events: [{ date: "2026-09-27", time: "11:00", project: "demo", sessionId: "01-session", kind: "user intent", text: "A follow-up after the note was saved." }],
  };
  const kept = await inspectSessionSummary(client, root, grown);
  assert.equal(kept.reused, true);
  assert.equal(kept.summary.small, summary.small);
  assert.equal((await inspectSessionSummary(client, root, grown, { force: true })).reused, false);
});
