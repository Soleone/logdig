import { stripVTControlCharacters } from "node:util";
import { progressStatus } from "./cli-status.js";

function cleanText(value) {
  return stripVTControlCharacters(String(value ?? "")).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
}

function fitLiveLine(line, columns) {
  const limit = Math.max(0, columns - 1);
  let width = 0;
  let fitted = "";
  for (const token of line.match(/\x1b\[[0-9;]*m|./gu) || []) {
    if (token.startsWith("\x1b[")) {
      fitted += token;
      continue;
    }
    // Conservatively allow two cells for non-ASCII text so panel rows never wrap.
    const cells = token.codePointAt(0) > 127 ? 2 : 1;
    if (width + cells > limit) break;
    width += cells;
    fitted += token;
  }
  return fitted + (line.includes("\x1b[") ? "\x1b[0m" : "");
}

export function createBackfillProgress({ total, concurrency, dryRun = false, stream = process.stdout, term = process.env.TERM, icons, noColor }) {
  const live = stream.isTTY && term !== "dumb" && !dryRun;
  const statusOptions = { isTTY: stream.isTTY, term, icons, noColor, pad: true };
  const sessions = Array.from({ length: total }, (_, index) => ({ index, lines: [], complete: false, failed: false }));
  const activeSessions = new Set();
  let waitingCount = 0;
  let waitingFailed = 0;
  let nextResult = 0;
  let completed = 0;
  let panelRows = 0;
  let refreshTimer;
  let closed = false;

  function clearPanel() {
    if (!panelRows) return;
    stream.write("\r" + "\x1b[1A\x1b[2K\r".repeat(panelRows));
    panelRows = 0;
  }

  function sessionLabel(event, status = event.status, elapsed = "") {
    const position = `${String(event.index).padStart(String(total).length, "0")}/${total}`;
    const timestamp = `${cleanText(event.date)}${event.time ? ` ${cleanText(event.time)}` : ""}`.padEnd(16);
    return `[${position}] ${timestamp} · ${progressStatus(status, statusOptions)} · ${elapsed ? `${elapsed} · ` : ""}${cleanText(event.project) || "session"} (${cleanText(event.sessionId).slice(-8)})`;
  }

  function renderPanel() {
    if (!live || closed) return;
    clearPanel();
    const activeCount = activeSessions.size;
    if (activeCount && !refreshTimer) {
      refreshTimer = setInterval(renderPanel, 1000);
      refreshTimer.unref();
    } else if (!activeCount && refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = undefined;
    }
    if (!activeCount && !waitingCount) return;
    const queued = total - completed - activeCount;
    const overhead = 1 + Number(activeCount > 0) + Number(waitingCount > 0);
    const capacity = Math.max(0, Math.min(concurrency, (stream.rows || 24) - 2 - overhead));
    const lines = [`Progress: ${completed}/${total} complete · ${activeCount} active · ${queued} queued`];
    if (activeCount) {
      const hidden = Math.max(0, activeCount - capacity);
      lines.push(`Active sessions (stage elapsed${hidden ? `; ${hidden} not shown` : ""}):`);
      const active = [...activeSessions].sort((left, right) => left.index - right.index);
      for (const session of active.slice(0, capacity)) {
        const seconds = Math.max(0, Math.floor((Date.now() - session.stageStartedAt) / 1000));
        const elapsed = `${String(Math.floor(seconds / 60)).padStart(2, "0")}m ${String(seconds % 60).padStart(2, "0")}s`;
        lines.push(sessionLabel(session.event, session.event.status, elapsed));
      }
    }
    if (waitingCount) {
      const blocker = String(nextResult + 1).padStart(String(total).length, "0");
      lines.push(`${waitingCount} finished session${waitingCount === 1 ? "" : "s"} waiting to print after #${blocker}.${waitingFailed ? ` ${waitingFailed} with errors.` : ""}`);
    }
    stream.write(lines.map((line) => fitLiveLine(line, stream.columns || 80)).join("\n") + "\n");
    panelRows = lines.length;
  }

  function onProgress(event) {
    if (closed) return;
    const session = sessions[event.index - 1];
    const previous = session.event;
    if (!previous || previous.phase !== event.phase || previous.blockId !== event.blockId || previous.date !== event.date || previous.time !== event.time) {
      session.stageStartedAt = Date.now();
    }
    session.event = event;
    if (!session.complete) activeSessions.add(session);
    if (event.phase === "error") session.failed = true;
    if (["complete", "skipped", "error"].includes(event.phase)) {
      const detail = event.error || event.reason;
      session.lines.push(`${sessionLabel(event)}${event.prerequisite ? " · prerequisite" : ""}${detail ? `: ${cleanText(detail)}` : ""}`);
      if (dryRun && event.dailyPath) {
        session.lines.push(`  Daily note: ${cleanText(event.dailyPath)}`, `  Full summary: ${cleanText(event.sessionPath)}`);
        if (event.prerequisite) session.lines.push("  Includes this earlier block to establish the continuation link.");
      }
    } else if (!live && event.phase === "summarizing") {
      stream.write(`Active ${sessionLabel(event)}\n`);
    }
    renderPanel();
  }

  function onSessionComplete({ index }) {
    if (closed) return;
    const session = sessions[index - 1];
    session.complete = true;
    activeSessions.delete(session);
    if (session.event) {
      waitingCount++;
      if (session.failed) waitingFailed++;
    }
    completed++;
    clearPanel();
    if (!live && !dryRun && index - 1 > nextResult) {
      const blocker = String(nextResult + 1).padStart(String(total).length, "0");
      stream.write(`Finished ${sessionLabel(session.event, session.failed ? "FAILED" : "DONE")} (waiting to print after #${blocker}; processing continues)\n`);
    }
    while (sessions[nextResult]?.complete) {
      const finished = sessions[nextResult];
      if (finished.event) {
        waitingCount--;
        if (finished.failed) waitingFailed--;
      }
      const { lines } = finished;
      if (lines.length) stream.write(lines.join("\n") + "\n");
      lines.length = 0;
      nextResult++;
    }
    renderPanel();
  }

  function close() {
    if (closed) return;
    clearPanel();
    closed = true;
    clearInterval(refreshTimer);
    refreshTimer = undefined;
    if (live) stream.removeListener("resize", renderPanel);
  }

  if (live) stream.on("resize", renderPanel);
  return { onProgress, onSessionComplete, close };
}
