import { createReadStream } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { appendDailyEntry, dailyEntryId, inspectDailyEntry, inspectSessionSummary, listJournaledSessions, saveSessionSummary } from "./journal.js";
import { SESSION_CODECS } from "./session-sources.js";
import { localParts, localTimeFormatter, sessionMetrics } from "./transcript.js";
import { DEFAULT_CONCURRENCY } from "./settings.js";
import { assignLegacyBlocks, blockInRange, workBlocksForSession } from "./work-blocks.js";

const DIR_SCAN_CONCURRENCY = 16;
const FILE_READ_CONCURRENCY = 24;
// Stream JSONL files above 64 MiB line-by-line so oversized transcripts never hit V8's max string length.
const LARGE_FILE_BYTES = 64 * 1024 * 1024;

async function parseSessionFile(file, codec, metadata, fileSize) {
  if (fileSize > LARGE_FILE_BYTES && codec.parseLines) {
    const input = createReadStream(file, { encoding: "utf8" });
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      return await codec.parseLines(lines, file, metadata);
    } finally {
      lines.close();
      input.destroy();
    }
  }
  return codec.parse(await readFile(file, "utf8"), file, metadata);
}

function createLimiter(limit) {
  let active = 0;
  const queue = [];
  return (task) => new Promise((resolve, reject) => {
    const run = async () => {
      active++;
      try {
        resolve(await task());
      } catch (error) {
        reject(error);
      } finally {
        active--;
        if (queue.length > 0) queue.shift()();
      }
    };
    if (active < limit) run();
    else queue.push(run);
  });
}

async function mapConcurrent(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  }));
  return results;
}

function localDate(timestamp, timeZone) {
  return localParts(timestamp, localTimeFormatter(timeZone)).date;
}

function shiftDate(date, amount) {
  const [year, month, day] = date.split("-").map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + amount));
  return shifted.toISOString().slice(0, 10);
}

function sessionEndTime(session) {
  for (let index = session.entries.length - 1; index >= 0; index--) {
    const entry = session.entries[index];
    const value = entry.timestamp ?? entry.message?.timestamp;
    if (typeof value === "number") return value;
    if (typeof value === "string") {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  const headerTime = Date.parse(session.header.timestamp || "");
  return Number.isFinite(headerTime) ? headerTime : 0;
}

// Subagent transcripts are work delegated by a session, not sessions the user ran.
const SKIPPED_DIRECTORIES = new Set(["subagent-artifacts", "subagents"]);

function isInsideDirectory(candidate, root) {
  if (!root) return false;
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function isTemporaryDirectory(cwd) {
  if (!cwd) return false;
  const resolved = path.resolve(cwd);
  const roots = [path.resolve(tmpdir())];
  if (process.platform !== "win32") roots.push("/tmp", "/var/tmp", "/private/tmp", "/private/var/tmp");
  return roots.some((root) => isInsideDirectory(resolved, root));
}

async function findSessionFiles(root, missingWarning, matchFile) {
  const files = [];
  const warnings = [];
  const pending = [root];

  while (pending.length > 0) {
    const batch = pending.splice(0, DIR_SCAN_CONCURRENCY);
    const listings = await Promise.all(batch.map(async (directory) => {
      try {
        return { directory, entries: await readdir(directory, { withFileTypes: true }) };
      } catch (error) {
        if (error.code === "ENOENT") {
          if (directory === root) warnings.push(missingWarning);
          return { directory, entries: [] };
        }
        throw error;
      }
    }));

    for (const { directory, entries } of listings) {
      for (const entry of entries) {
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (!SKIPPED_DIRECTORIES.has(entry.name)) pending.push(fullPath);
        } else if (entry.isFile() && entry.name.endsWith(".jsonl") && entry.name !== "session.jsonl") {
          if (!matchFile || matchFile(fullPath, entry.name)) files.push(fullPath);
        }
      }
    }
  }

  return { files, warnings };
}

export async function collectSessions({
  sessionDirectory,
  claudeSessionDirectory,
  codexSessionDirectory,
  agySessionDirectory,
  timeZone,
  days,
  currentSession,
  skipToday = false,
  onFiles,
}) {
  const folders = { sessionDirectory, claudeSessionDirectory, codexSessionDirectory, agySessionDirectory };
  const warnings = [];
  const currentId = currentSession?.header.id;
  const currentPath = currentSession?.sourcePath;
  const now = Date.now();
  const today = localDate(now, timeZone);
  const lastDate = skipToday ? shiftDate(today, -1) : today;
  const firstDate = days ? shiftDate(lastDate, 1 - days) : undefined;
  const modifiedAfter = days ? now - (days + 1 + Number(skipToday)) * 86400000 : undefined;

  // The total grows while folders are still being listed.
  const files = { checked: 0, total: 0 };
  const codecResults = await Promise.all(SESSION_CODECS.map(async (codec) => {
    const configured = folders[codec.directorySetting];
    const directories = Array.isArray(configured) ? configured : configured ? [configured] : [];
    if (!directories.length) return { codec, warnings: [], loaded: [] };
    const perDirectory = await Promise.all(directories.map(async (directory) => {
      const found = await findSessionFiles(directory, codec.missingWarning(directory), codec.matchFile);
      const metadata = found.files.length && codec.prepareDirectory ? await codec.prepareDirectory(directory) : undefined;
      const candidateFiles = found.files.filter((file) => file !== currentPath);
      files.total += candidateFiles.length;
      const loaded = await mapConcurrent(candidateFiles, FILE_READ_CONCURRENCY, async (file) => {
        try {
          const fileStat = await stat(file);
          if (modifiedAfter && fileStat.mtimeMs < modifiedAfter) return undefined;
          const session = await parseSessionFile(file, codec, metadata, fileStat.size);
          return { session: { ...session, agent: codec.agent } };
        } catch (error) {
          return { warning: `${path.basename(file)}: ${error.message}` };
        } finally {
          files.checked++;
          onFiles?.(files);
        }
      });
      return { warnings: found.warnings, loaded };
    }));
    return {
      codec,
      warnings: perDirectory.flatMap((item) => item.warnings),
      loaded: perDirectory.flatMap((item) => item.loaded),
    };
  }));

  const endTimes = new WeakMap();
  const endTimeOf = (session) => {
    let time = endTimes.get(session);
    if (time === undefined) {
      time = sessionEndTime(session);
      endTimes.set(session, time);
    }
    return time;
  };
  const compareSessions = (left, right) => endTimeOf(left) - endTimeOf(right) || left.header.id.localeCompare(right.header.id);

  const sessions = [];
  const seen = new Set();
  for (const { codec, warnings: codecWarnings, loaded } of codecResults) {
    warnings.push(...codecWarnings);
    const parsed = [];
    for (const item of loaded) {
      if (!item) continue;
      if (item.warning) {
        warnings.push(item.warning);
        continue;
      }
      const { session } = item;
      if (session.header.id === currentId || seen.has(session.header.id)) continue;
      // Sessions run in system temp directories are typically test harnesses or evals, not user projects.
      if (isTemporaryDirectory(session.header.cwd)) continue;
      seen.add(session.header.id);
      parsed.push(session);
    }

    // Collapsing shared records keeps the earlier session, so order by end time first.
    parsed.sort(compareSessions);
    sessions.push(...(codec.collapse ? codec.collapse(parsed) : parsed));
  }

  if (currentSession && !seen.has(currentSession.header.id)) sessions.push(currentSession);
  sessions.sort(compareSessions);
  return { sessions, warnings, firstDate, lastDate, ...(skipToday ? { skipToday: true } : {}) };
}

function selectedBlockIndexes(blocks, versions, range) {
  const selected = new Set(blocks.flatMap((block, index) => blockInRange(block, range) ? [index] : []));
  // A continuation must link to a real snapshot, not a predicted filename.
  for (let index = blocks.length - 1; index > 0; index--) {
    if (selected.has(index) && !versions.some((version) => version.blockId === blocks[index - 1].blockId && version.summary)) {
      selected.add(index - 1);
    }
  }
  return selected;
}

async function precedingSnapshot(modelClient, previous, versions, settings) {
  const snapshots = versions.filter((version) => version.blockId === previous.blockId && version.summary);
  if (!snapshots.length) throw new Error("preceding work block has no saved snapshot; fix its error and retry");
  const cached = await inspectSessionSummary(modelClient, settings.cacheDirectory, previous);
  const expectedId = dailyEntryId({
    sessionId: previous.header.id,
    blockId: previous.blockId,
    cacheFingerprint: cached.cacheFingerprint,
    continuationOf: cached.continuationOf,
    summaryLevel: settings.dailySummary,
  }, settings.dailyHeader);
  return (snapshots.find((snapshot) => snapshot.id === expectedId) || snapshots[0]).id;
}

export async function writeSessions(modelClient, sessions, settings, range = {}) {
  let summariesCreated = 0;
  let summariesReused = 0;
  let entriesAppended = 0;
  let entriesUpdated = 0;
  let entriesSkipped = 0;
  let sessionsSkipped = 0;
  let blocksExcludedToday = 0;
  const dates = new Set();
  const dailyPaths = new Set();
  const results = sessions.map(() => ({ errors: [], sessionResults: [] }));
  const sessionIds = new Set(sessions.map((session) => session.header.id));
  const journaledEntries = range.journaledEntries || await listJournaledSessions(settings.cacheDirectory, { sessionIds });
  const dailyCache = new Map();
  const maxConcurrency = settings.concurrency ?? DEFAULT_CONCURRENCY;
  const runModel = createLimiter(maxConcurrency);
  let dailyWrites = Promise.resolve();
  const writeDailyEntry = (entry) => {
    // Entry migration can touch multiple dates, so serialize all daily-note read/modify/writes.
    const pending = dailyWrites.then(() => appendDailyEntry(settings.dailyDirectory, settings.dailyHeader, entry, journaledEntries, settings.dailyHeaderAnchor, dailyCache));
    // The caller reports a failed write; it must not poison later queued writes.
    dailyWrites = pending.catch(() => {});
    return pending;
  };

  function planSession(session) {
    let blocks;
    try {
      blocks = workBlocksForSession(session, settings.timeZone);
    } catch (error) {
      return { error };
    }
    const versions = journaledEntries.get(session.header.id) || [];
    journaledEntries.set(session.header.id, versions);
    assignLegacyBlocks(versions, blocks);
    return { blocks, versions, selected: selectedBlockIndexes(blocks, versions, range) };
  }

  const plans = sessions.map(planSession);
  range.onPlan?.(plans.flatMap(({ blocks = [], selected }) => blocks
    .filter((_, blockIndex) => selected.has(blockIndex))
    .map(({ blockId, project, date }) => ({ blockId, project, date }))));

  async function writeSession(session, index) {
    const { errors, sessionResults } = results[index];
    const progress = { index: index + 1, total: sessions.length, sessionId: session.header.id };
    const { blocks, versions, selected, error } = plans[index];
    if (error) {
      errors.push(`${session.header.id}: ${error.message}`);
      sessionResults.push({ sessionId: session.header.id, status: "error", error: error.message });
      range.onProgress?.({ ...progress, phase: "error", status: "FAILED", error: error.message });
      return;
    }
    const excludedToday = range.skipToday ? blocks.filter((block) => block.activityDates.some((date) => date > range.lastDate)).length : 0;
    blocksExcludedToday += excludedToday;
    if (!selected.size) {
      sessionsSkipped++;
      const reason = excludedToday ? "work periods active today (--skip-today)" : blocks.length ? "outside date range" : "no journalable events";
      const latestBlock = blocks.at(-1);
      sessionResults.push({ sessionId: session.header.id, status: "skipped", reason });
      range.onProgress?.({
        ...progress,
        ...(latestBlock && { project: latestBlock.project, date: latestBlock.date, time: latestBlock.time }),
        phase: "skipped",
        status: "SKIPPED",
        reason,
      });
      return;
    }

    const plannedSnapshots = new Map();
    for (const [blockIndex, block] of blocks.entries()) {
      if (!selected.has(blockIndex)) continue;
      if (range.stopSignal?.aborted) break;
      const blockProgress = {
        ...progress, blockId: block.blockId, blockIndex: blockIndex + 1, blockTotal: blocks.length,
        project: block.project, date: block.date, time: block.time, prerequisite: !blockInRange(block, range),
      };
      try {
        const previous = blocks[blockIndex - 1];
        const continuationOf = previous
          ? plannedSnapshots.get(previous.blockId) || await precedingSnapshot(modelClient, previous, versions, settings)
          : undefined;
        const journalBlock = { ...block, continuationOf };
        const { prerequisite } = blockProgress;
        range.onProgress?.({ ...blockProgress, phase: "checking", status: "CHECKING" });
        // --force rewrites the summaries for the selected days only, never for prerequisite blocks outside them.
        const force = Boolean(range.force) && !prerequisite;
        const cached = range.dryRun
          ? await inspectSessionSummary(modelClient, settings.cacheDirectory, journalBlock, { force })
          : await saveSessionSummary(modelClient, settings.cacheDirectory, journalBlock, {
            force,
            runModel,
            concurrency: maxConcurrency,
            onGenerate: () => range.onProgress?.({ ...blockProgress, phase: "summarizing", status: "SUMMARIZING" }),
          });
        if (cached.reused) summariesReused++;
        else summariesCreated++;

        const entry = {
          date: block.date,
          time: block.time,
          project: block.project,
          sessionId: session.header.id,
          blockId: block.blockId,
          blockStart: block.blockStart,
          continuationOf,
          cacheFingerprint: cached.cacheFingerprint,
          sessionPath: cached.sessionPath,
          sourceFingerprint: cached.sourceFingerprint,
          ...(range.dryRun ? {} : { metrics: sessionMetrics(block) }),
          summaryLevel: settings.dailySummary,
          summary: cached.summary?.[settings.dailySummary],
        };
        const dailyEntry = range.dryRun
          ? await inspectDailyEntry(settings.dailyDirectory, settings.dailyHeader, entry, journaledEntries, dailyCache)
          : await writeDailyEntry(entry);
        if (dailyEntry.updated) entriesUpdated++;
        else if (dailyEntry.appended) entriesAppended++;
        else entriesSkipped++;
        const entryId = dailyEntryId(entry, settings.dailyHeader);
        plannedSnapshots.set(block.blockId, entryId);
        sessionResults.push({
          sessionId: session.header.id,
          blockId: block.blockId,
          project: block.project,
          date: block.date,
          time: block.time,
          activityDates: block.activityDates,
          prerequisite,
          continuationOf,
          entryPresent: !dailyEntry.appended && !dailyEntry.updated,
          entryUpdated: Boolean(dailyEntry.updated),
          legacyEntry: dailyEntry.legacyEntry,
          summaryReused: cached.reused,
          sourceFingerprint: cached.sourceFingerprint,
          cacheFingerprint: cached.cacheFingerprint,
          sessionPath: cached.sessionPath,
          dailyPath: dailyEntry.dailyPath,
        });
        // Dry-run predictions stay in plannedSnapshots, never in the real index.
        if (!range.dryRun) {
          const versionIndex = versions.findIndex((version) => version.id === entryId);
          const updatedVersion = { ...entry, id: entryId, summary: cached.summary };
          if (versionIndex === -1) versions.push(updatedVersion);
          else versions[versionIndex] = updatedVersion;
        }
        dates.add(block.date);
        dailyPaths.add(dailyEntry.dailyPath);
        range.onProgress?.({
          ...blockProgress,
          phase: "complete",
          prerequisite,
          summaryReused: cached.reused,
          sessionPath: cached.sessionPath,
          dailyPath: dailyEntry.dailyPath,
          status: range.dryRun ? "PREVIEW" : dailyEntry.updated ? "UPDATED" : dailyEntry.appended ? "SAVED" : "CURRENT",
        });
      } catch (error) {
        errors.push(`${session.header.id}: ${block.date} ${block.time}: ${error.message}`);
        sessionResults.push({ sessionId: session.header.id, blockId: block.blockId, status: "error", error: error.message });
        range.onProgress?.({ ...blockProgress, phase: "error", status: "FAILED", error: error.message });
      }
    }
  }

  let nextIndex = 0;
  const concurrency = Math.min(maxConcurrency, sessions.length);
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (nextIndex < sessions.length && !range.stopSignal?.aborted) {
      const index = nextIndex++;
      await writeSession(sessions[index], index);
      range.onSessionComplete?.({ index: index + 1, total: sessions.length, sessionId: sessions[index].header.id });
    }
  }));

  return {
    summariesCreated, summariesReused, entriesAppended, entriesUpdated, entriesSkipped, sessionsSkipped, blocksExcludedToday,
    stopped: Boolean(range.stopSignal?.aborted),
    dates: [...dates].sort(), dailyPaths: [...dailyPaths].sort(),
    errors: results.flatMap((result) => result.errors),
    sessionResults: results.flatMap((result) => result.sessionResults),
  };
}

export function parseBackfillArgument(argument = "", command = "backfill") {
  const value = argument.trim().toLowerCase() || "3";
  if (value === "all") return { all: true };
  const days = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(days) || days < 1 || days > 3650) {
    throw new Error(`Usage: logdig ${command} [number-of-days|all]. Choose 1 to 3650 days, or 'all'.`);
  }
  return { days };
}
