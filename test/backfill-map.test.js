import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import stringWidth from "fast-string-width";
import { createBackfillMap } from "../src/backfill-map.js";

class Terminal extends EventEmitter {
  columns = 80;
  rows = 24;
  output = "";
  lines = [""];
  row = 0;

  write(text) {
    this.output += text;
    for (const token of text.match(/\x1b\[\??[0-9;]*[A-Za-z]|[^\x1b]/gsu) || []) {
      if (/^\x1b\[\d+A$/.test(token)) this.row -= Number(token.slice(2, -1));
      else if (token === "\x1b[K") this.lines[this.row] = this.pending;
      else if (token === "\x1b[J") this.lines.length = this.row;
      else if (token === "\r") this.pending = "";
      else if (token === "\n") { this.row++; this.pending = ""; }
      else if (!token.startsWith("\x1b")) this.pending = (this.pending || "") + token;
    }
  }

  screen() {
    return this.lines.map((line) => line.trimEnd());
  }

  rowOf(label) {
    return this.screen().find((line) => line.includes(label));
  }
}

const periodsOn = (date, projects) => projects.map((project, index) => ({ blockId: `${date}-${index}`, project, date }));

function fixture(t, periods, { columns, rows, ...options } = {}) {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 10_000 });
  const stream = new Terminal();
  if (columns) stream.columns = columns;
  if (rows) stream.rows = rows;
  const map = createBackfillMap({ rangeLabel: "last 3 days", concurrency: 2, stream, icons: true, noColor: true, ...options });
  map.onPlan(periods);
  return { stream, map, tick: (ms) => t.mock.timers.tick(ms) };
}

const start = (blockId) => ({ blockId, phase: "checking" });
const complete = (blockId) => ({ blockId, phase: "complete" });
const fail = (blockId) => ({ blockId, phase: "error" });

test("every period starts as an empty square and is filled in place", (t) => {
  const periods = [...periodsOn("2026-12-28", ["atlas", "relay"]), ...periodsOn("2026-12-30", ["atlas"])];
  const { stream, map, tick } = fixture(t, periods, { firstDate: "2026-12-28", lastDate: "2026-12-30" });
  assert.match(stream.screen()[0], /last 3 days · 0 found/);
  tick(1000);
  assert.match(stream.rowOf("Mon Dec 28"), /□ □ +0\/2$/);
  assert.match(stream.rowOf("Tue Dec 29"), /-$/);
  assert.match(stream.rowOf("Wed Dec 30"), /□ +0\/1$/);
  assert.match(stream.screen().join("\n"), /■ atlas 0\/2 +■ relay 0\/1/);
  const height = stream.screen().length;

  map.onProgress(start("2026-12-28-1"));
  tick(1000);
  assert.match(stream.rowOf("Mon Dec 28"), /□ [□▣] +0\/2$/);
  assert.match(stream.screen().join("\n"), /■ relay +Mon Dec 28  00m 01s/);

  map.onProgress(complete("2026-12-28-1"));
  tick(1000);
  assert.match(stream.rowOf("Mon Dec 28"), /□ ■ +1\/2$/);
  assert.match(stream.screen().join("\n"), /■ atlas 0\/2 +■ relay 1\/1/);
  assert.match(stream.screen()[0], /1\/3/);
  assert.equal(stream.screen().length, height);
  map.close();
});

test("the finished map stays with a project key, and failures keep their day unchecked", (t) => {
  const periods = periodsOn("2026-12-28", ["atlas", "relay", "atlas"]);
  const { stream, map, tick } = fixture(t, periods);
  map.onProgress(start("2026-12-28-0"));
  map.onProgress(complete("2026-12-28-0"));
  // A missing continuation snapshot fails before the period reaches a worker.
  map.onProgress(fail("2026-12-28-1"));
  map.onProgress(start("2026-12-28-2"));
  map.onProgress(complete("2026-12-28-2"));
  map.close();
  assert.match(stream.rowOf("Mon Dec 28"), /■ ✗ ■ +2\/3$/);
  assert.match(stream.screen()[0], /3\/3 .* 1 failed · finished/);
  assert.match(stream.screen().at(-1), /■ atlas 2 +■ relay 1/);
  assert.doesNotMatch(stream.screen().join("\n"), /idle/);

  const { output } = stream;
  assert.ok(output.endsWith("\x1b[?25h"), "the cursor is shown again");
  tick(1000);
  map.close();
  assert.equal(stream.output, output);
  assert.equal(stream.listenerCount("resize"), 0);
});

test("an interrupted run leaves the unfilled squares behind", (t) => {
  const { stream, map, tick } = fixture(t, periodsOn("2026-12-28", ["atlas", "relay"]));
  map.onProgress(start("2026-12-28-0"));
  tick(1000);
  map.onStopping();
  assert.match(stream.screen()[0], /stopping$/);
  assert.match(stream.screen().at(-1), /Wrapping up active summaries\. Press Ctrl\+C again to abort\./);
  assert.ok(stream.screen().length < stream.rows);
  map.close();
  assert.match(stream.screen()[0], /0\/2 .* stopped/);
  assert.doesNotMatch(stream.screen().join("\n"), /Wrapping up active summaries/);
  assert.match(stream.rowOf("Mon Dec 28"), /□ □ +0\/2$/);
});

test("ranges that are too long for daily rows are grouped by week, then month", (t) => {
  const days = Array.from({ length: 60 }, (_, index) => new Date(Date.UTC(2026, 9, 1 + index)).toISOString().slice(0, 10));
  const { stream, map, tick } = fixture(t, days.flatMap((date) => periodsOn(date, ["atlas"])));
  tick(1000);
  assert.match(stream.rowOf("Week Sep 28"), /(□ ){4} +0\/4$/);
  stream.rows = 14;
  stream.emit("resize");
  assert.match(stream.rowOf("Oct 2026"), /0\/31$/);
  map.close();
});

test("a history that never fits follows the work and stays within the terminal", (t) => {
  const days = Array.from({ length: 30 }, (_, index) => `2026-12-${String(index + 1).padStart(2, "0")}`);
  const busy = days.flatMap((date) => periodsOn(date, Array(40).fill("atlas")));
  const { stream, map, tick } = fixture(t, busy);
  for (const { blockId } of busy.slice(0, 400)) map.onProgress(complete(blockId));
  tick(1000);
  assert.ok(stream.screen().length < stream.rows);
  assert.match(stream.rowOf("Fri Dec 11"), /0\/40$/);
  assert.equal(stream.rowOf("Thu Dec 10"), undefined);
  map.close();
});

test("lines stay within narrow terminals and project names cannot inject controls", (t) => {
  const projects = ["项目".repeat(20), "evil\x1b[2J\nname", ...Array(20).fill("atlas")];
  const { stream, map, tick } = fixture(t, periodsOn("2026-12-28", projects), { columns: 40 });
  map.onProgress(start("2026-12-28-0"));
  map.onProgress(start("2026-12-28-1"));
  tick(1000);
  for (const line of stream.screen()) assert.ok(stringWidth(line) < 40, line);
  assert.doesNotMatch(stream.output, /\x1b\[2J/);
  map.close();
  assert.equal(stream.screen().join("").match(/□/g).length, projects.length);
});

test("the busiest projects keep their own color and the rest share one", (t) => {
  const projects = Array.from({ length: 9 }, (_, index) => Array(9 - index).fill(`project-${index}`)).flat();
  const { stream, map, tick } = fixture(t, periodsOn("2026-12-28", projects), { noColor: false, columns: 200 });
  tick(1000);
  const waiting = stream.output.split("\n").findLast((line) => line.includes("Mon Dec 28")).match(/\x1b\[2;38;5;\d+m□/g);
  assert.equal(waiting.length, projects.length);
  assert.equal(new Set(waiting).size, 8);
  for (const index of projects.keys()) map.onProgress(complete(`2026-12-28-${index}`));
  map.close();
  const squares = stream.output.split("\n").findLast((line) => line.includes("Mon Dec 28")).match(/\x1b\[[0-9;]+m■/g);
  assert.equal(new Set(squares).size, 8);
  assert.match(stream.screen().at(-1), /2 more projects/);
});

test("text markers replace symbols when icons are off, and an empty plan draws nothing", (t) => {
  const { stream, map, tick } = fixture(t, periodsOn("2026-12-28", ["atlas", "relay"]), { icons: false });
  map.onProgress(complete("2026-12-28-0"));
  tick(1000);
  assert.match(stream.rowOf("Mon Dec 28"), /# \. +1\/2$/);
  map.close();

  const empty = new Terminal();
  const emptyMap = createBackfillMap({ rangeLabel: "last 1 day", concurrency: 2, stream: empty });
  emptyMap.onPlan([]);
  emptyMap.close();
  assert.equal(empty.output, "");
});

test("a dry run fills only periods that already have a summary", (t) => {
  const { stream, map, tick } = fixture(t, periodsOn("2026-12-28", ["atlas", "relay", "atlas"]), { dryRun: true });
  map.onProgress(start("2026-12-28-0"));
  map.onProgress({ ...complete("2026-12-28-0"), summaryReused: false });
  map.onProgress({ ...complete("2026-12-28-1"), summaryReused: true });
  tick(1000);
  assert.match(stream.screen()[0], /LogDig preview · last 3 days · 2\/3 checked/);
  assert.match(stream.rowOf("Mon Dec 28"), /□ ■ □ +1\/3$/);
  assert.doesNotMatch(stream.screen().join("\n"), /idle/);

  map.onProgress({ ...complete("2026-12-28-2"), summaryReused: false });
  map.close();
  assert.match(stream.screen()[0], /3 work periods · 2 to summarize$/);
  assert.match(stream.screen().at(-1), /□ needs a summary +■ already summarized/);
});

test("an interrupted dry run says it stopped instead of reporting totals", (t) => {
  const { stream, map } = fixture(t, periodsOn("2026-12-28", ["atlas", "relay"]), { dryRun: true });
  map.onProgress({ ...complete("2026-12-28-0"), summaryReused: false });
  map.close();
  assert.match(stream.screen()[0], /1\/2 checked .* stopped$/);
});
