import stringWidth from "fast-string-width";
import { cleanText, clipToWidth, formatElapsed, padToWidth } from "./terminal-text.js";

const REDRAW_MS = 125;
const REVEAL_MS = 600;
const BLINK_MS = 400;
const LABEL_WIDTH = 11;
const COUNT_WIDTH = 9;
const PROJECT_WIDTH = 20;

const BOLD = "1";
const DIM = "2";
const RED = "31";
const GREEN = "32";
const YELLOW = "33";
// Mid-tone 256-color values stay readable on light and dark terminals. Red is reserved for failures.
const PROJECT_COLORS = ["71", "178", "75", "205", "208", "141", "44"].map((color) => `38;5;${color}`);
const OTHER_PROJECTS_COLOR = "38;5;246";

const SYMBOLS = { waiting: "□", active: "▣", done: "■", failed: "✗", complete: "✓" };
const TEXT_SYMBOLS = { waiting: ".", active: "o", done: "#", failed: "x", complete: "ok" };

const dayFormat = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "2-digit", timeZone: "UTC" });
const weekFormat = new Intl.DateTimeFormat("en-US", { month: "short", day: "2-digit", timeZone: "UTC" });
const monthFormat = new Intl.DateTimeFormat("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
const utcDate = (date) => new Date(`${date}T00:00:00Z`);

function shiftDays(date, days) {
  const shifted = utcDate(date);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted.toISOString().slice(0, 10);
}

const DAY = { start: (date) => date, label: (date) => dayFormat.format(utcDate(date)).replace(",", "") };
const WEEK = { start: (date) => shiftDays(date, -((utcDate(date).getUTCDay() + 6) % 7)), label: (date) => `Week ${weekFormat.format(utcDate(date))}` };
const MONTH = { start: (date) => `${date.slice(0, 7)}-01`, label: (date) => monthFormat.format(utcDate(date)) };

function groupPeriods(periods, { start, label }, emptyDates = []) {
  const groups = new Map(emptyDates.map((date) => [date, []]));
  for (const period of periods) {
    const key = start(period.date);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(period);
  }
  return [...groups].sort(([left], [right]) => left.localeCompare(right)).map(([date, items]) => ({ label: label(date), periods: items }));
}

function datesBetween(first, last) {
  const dates = [];
  for (let date = first; date && date <= last; date = shiftDays(date, 1)) dates.push(date);
  return dates;
}

const isFinished = (period) => period.state === "done" || period.state === "failed";

// One square per work period, laid out before the run and filled in place as each period finishes.
// A dry run fills only the periods that already have a summary; the empty ones are what a real run would do.
export function createBackfillMap({
  rangeLabel, firstDate, lastDate, concurrency, dryRun = false,
  stream = process.stdout,
  icons = process.env.LOGDIG_ICONS !== "0",
  noColor = process.env.NO_COLOR !== undefined,
}) {
  const symbols = icons ? SYMBOLS : TEXT_SYMBOLS;
  const style = (code, text) => noColor ? text : `\x1b[${code}m${text}\x1b[0m`;
  const workers = Array(concurrency).fill(undefined);
  let periods = new Map();
  let projects = [];
  let projectColors = new Map();
  let groupings = [];
  let startedAt;
  let refreshTimer;
  let panelRows = 0;
  let lastFrame;
  let stopping = false;

  const colorOf = (project) => projectColors.get(project) || OTHER_PROJECTS_COLOR;

  function square(period, now, final) {
    if (period.state === "failed") return style(RED, symbols.failed);
    if (period.state === "active" && !final) {
      return style(colorOf(period.project), Math.floor(now / BLINK_MS) % 2 ? symbols.waiting : symbols.active);
    }
    if (period.state !== "done") return style(`${DIM};${colorOf(period.project)}`, symbols.waiting);
    const justFinished = !final && now - period.finishedAt < BLINK_MS;
    return style(justFinished ? BOLD : colorOf(period.project), symbols.done);
  }

  function groupCount(group) {
    if (!group.periods.length) return style(DIM, "-");
    const done = group.periods.filter((period) => period.state === "done").length;
    if (done === group.periods.length) return style(GREEN, symbols.complete);
    const count = `${done}/${group.periods.length}`;
    return group.periods.every(isFinished) ? style(RED, count) : style(DIM, count);
  }

  function squaresPerLine() {
    return Math.max(1, Math.floor(((stream.columns || 80) - 1 - LABEL_WIDTH - 4 - COUNT_WIDTH) / 2));
  }

  function lineCount(groups) {
    const perLine = squaresPerLine();
    return groups.reduce((lines, group) => lines + Math.max(1, Math.ceil(group.periods.length / perLine)), 0);
  }

  function mapLines(groups, now, { final, revealed }) {
    const perLine = squaresPerLine();
    const widest = Math.min(perLine, Math.max(...groups.map((group) => group.periods.length)));
    return groups.flatMap((group, index) => {
      if (index >= revealed) return [style(DIM, `  ${group.label}`)];
      const labelStyle = group.periods.some((period) => period.state === "active") ? BOLD : group.periods.every(isFinished) && group.periods.length ? "0" : DIM;
      const lines = [];
      for (let start = 0; start === 0 || start < group.periods.length; start += perLine) {
        const row = group.periods.slice(start, start + perLine);
        const label = style(labelStyle, `  ${(start ? "" : group.label).padEnd(LABEL_WIDTH)}`);
        const squares = row.map((period) => `${square(period, now, final)} `).join("");
        lines.push(`${label}  ${squares}${start ? "" : `${"  ".repeat(widest - row.length)} ${groupCount(group)}`}`);
      }
      return lines;
    });
  }

  function headerLine(now, { final, shown }) {
    const all = [...periods.values()];
    const finished = all.filter(isFinished).length;
    const failed = all.filter((period) => period.state === "failed").length;
    const parts = [`${style(BOLD, dryRun ? "LogDig preview" : "LogDig backfill")}${style(DIM, ` · ${rangeLabel}`)}`];
    if (shown < 1) return [...parts, `${Math.round(all.length * shown)} found`].join(style(DIM, " · "));
    const checked = all.filter((period) => period.checked).length;
    if (dryRun && final && checked === all.length) {
      parts.push(`${all.length} work period${all.length === 1 ? "" : "s"}`, style(BOLD, `${all.length - finished} to summarize`));
      if (failed) parts.push(style(RED, `${failed} failed`));
      return parts.join(style(DIM, " · "));
    }
    parts.push(style(BOLD, dryRun ? `${checked}/${all.length} checked` : `${finished}/${all.length}`), style(DIM, formatElapsed(now - startedAt)));
    if (failed) parts.push(style(RED, `${failed} failed`));
    if (final) parts.push(checked === all.length ? style(GREEN, "finished") : style(RED, "stopped"));
    else if (stopping) parts.push(style(YELLOW, "stopping"));
    return parts.join(style(DIM, " · "));
  }

  function workerLines(now, limit) {
    const active = workers.filter(Boolean).length;
    const lines = workers.slice(0, limit).map((period) => period
      ? `  ${style(colorOf(period.project), `${symbols.done} ${padToWidth(clipToWidth(period.project, PROJECT_WIDTH), PROJECT_WIDTH)}`)}  ${style(DIM, DAY.label(period.date))}  ${formatElapsed(now - period.startedAt)}`
      : style(DIM, "  · idle"));
    const hidden = active - workers.slice(0, limit).filter(Boolean).length;
    if (hidden) lines[limit - 1] = style(DIM, `  + ${hidden + Number(Boolean(workers[limit - 1]))} more working`);
    return lines;
  }

  function projectKey({ live = false } = {}) {
    const items = projects.slice(0, PROJECT_COLORS.length).map(({ project, items: group }) => {
      const progress = live ? `${group.filter((period) => period.state === "done").length}/${group.length}` : group.length;
      return { color: colorOf(project), text: `${clipToWidth(project, PROJECT_WIDTH)} ${progress}` };
    });
    const others = projects.length - items.length;
    if (others) items.push({ color: OTHER_PROJECTS_COLOR, text: `${others} more project${others === 1 ? "" : "s"}` });
    const lines = [];
    let width = Infinity;
    for (const { color, text } of items) {
      const itemWidth = stringWidth(text) + 5;
      if (width + itemWidth > (stream.columns || 80)) {
        lines.push("  ");
        width = 2;
      }
      lines[lines.length - 1] += `${style(color, symbols.done)} ${text}   `;
      width += itemWidth;
    }
    return lines;
  }

  const visibleWorkers = () => dryRun ? 0 : Math.min(concurrency, Math.max(1, Math.floor((stream.rows || 24) / 4)));
  // Header, surrounding blank lines, the project key, optional workers, and the cursor's own line.
  const mapCapacity = (keyLines, workers, extraLines = 0) => Math.max(1, (stream.rows || 24) - 4 - keyLines - (workers ? workers + 1 : 0) - extraLines);

  function finalFrame(now) {
    // Permanent output may scroll, but a map that never fit is left behind in its shortest form.
    const key = projectKey();
    const capacity = mapCapacity(key.length, 0);
    const groups = groupings.find((candidate) => lineCount(candidate) <= capacity)
      || groupings.reduce((shortest, candidate) => lineCount(candidate) < lineCount(shortest) ? candidate : shortest);
    return [headerLine(now, { final: true, shown: 1 }), "", ...mapLines(groups, now, { final: true, revealed: Infinity }), "", ...key, ...(dryRun ? ["", `  ${symbols.waiting} needs a summary   ${symbols.done} already summarized`] : [])];
  }

  function liveFrame(now) {
    const shown = Math.min(1, (now - startedAt) / REVEAL_MS);
    const key = projectKey({ live: !dryRun });
    const workers = visibleWorkers();
    const notice = stopping ? ["", style(YELLOW, "  Wrapping up active summaries. Press Ctrl+C again to abort.")] : [];
    const capacity = mapCapacity(key.length, workers, notice.length);
    const groups = groupings.find((candidate) => lineCount(candidate) <= capacity) || groupings[0];
    let lines = mapLines(groups, now, { final: false, revealed: Math.ceil(groups.length * shown) });
    if (lines.length > capacity) {
      const unfinished = groups.findIndex((group) => !group.periods.every(isFinished));
      const start = lineCount(groups.slice(0, Math.max(0, unfinished)));
      lines = lines.slice(Math.min(start, lines.length - capacity)).slice(0, capacity);
    }
    return [headerLine(now, { final: false, shown }), "", ...lines, "", ...key, ...(workers ? ["", ...workerLines(now, workers)] : []), ...notice];
  }

  function draw(lines) {
    const frame = lines.map((line) => `${clipToWidth(line, (stream.columns || 80) - 1)}\x1b[K\n`).join("");
    if (frame === lastFrame) return;
    stream.write(`\r${panelRows ? `\x1b[${panelRows}A` : ""}${frame}\x1b[J`);
    lastFrame = frame;
    panelRows = lines.length;
  }

  const redraw = () => draw(liveFrame(Date.now()));

  function onPlan(planned) {
    if (!planned.length) return;
    periods = new Map(planned.map(({ blockId, project, date }) => [blockId, { project: cleanText(project), date, state: "waiting" }]));
    const all = [...periods.values()];
    projects = [...Map.groupBy(all, (period) => period.project)]
      .map(([project, items]) => ({ project, items }))
      .sort((left, right) => right.items.length - left.items.length || left.project.localeCompare(right.project));
    projectColors = new Map(projects.slice(0, PROJECT_COLORS.length).map(({ project }, index) => [project, PROJECT_COLORS[index]]));
    groupings = [groupPeriods(all, DAY, datesBetween(firstDate, lastDate)), groupPeriods(all, WEEK), groupPeriods(all, MONTH)];
    startedAt = Date.now();
    stream.write("\x1b[?25l");
    stream.on("resize", redraw);
    refreshTimer = setInterval(redraw, REDRAW_MS);
    redraw();
  }

  function onProgress(event) {
    const period = periods.get(event.blockId);
    // Skipped and unreadable sessions have no square; the CLI reports them after the run.
    if (!period) return;
    if (event.phase === "complete" || event.phase === "error") {
      period.checked = true;
      if (dryRun && event.phase === "complete" && !event.summaryReused) return;
      period.state = event.phase === "complete" ? "done" : "failed";
      period.finishedAt = Date.now();
      // A period can fail before it ever reaches a worker row.
      const worker = workers.indexOf(period);
      if (worker !== -1) workers[worker] = undefined;
    } else if (period.state === "waiting" && !dryRun) {
      period.state = "active";
      period.startedAt = Date.now();
      workers[workers.indexOf(undefined)] = period;
    }
  }

  function onStopping() {
    if (stopping) return;
    stopping = true;
    if (refreshTimer) redraw();
  }

  function close() {
    if (!refreshTimer) return;
    clearInterval(refreshTimer);
    refreshTimer = undefined;
    stream.removeListener("resize", redraw);
    draw(finalFrame(Date.now()));
    stream.write("\x1b[?25h");
  }

  return { onPlan, onProgress, onStopping, close };
}
