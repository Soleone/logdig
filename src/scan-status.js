import { clipToWidth, formatElapsed } from "./terminal-text.js";

const REDRAW_MS = 125;

// One self-erasing line while history is read, so a large history never looks like a hang.
export function createScanStatus({ stream = process.stdout, term = process.env.TERM, enabled = true } = {}) {
  if (!enabled || !stream.isTTY || term === "dumb") return { onFiles() {}, close() {} };
  const startedAt = Date.now();
  let checked = 0;
  let total = 0;

  function draw() {
    const files = total ? ` · ${checked.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} files` : "";
    stream.write(`\r${clipToWidth(`Reading session history${files} · ${formatElapsed(Date.now() - startedAt)}`, (stream.columns || 80) - 1)}\x1b[K`);
  }

  const timer = setInterval(draw, REDRAW_MS);
  draw();
  return {
    onFiles(counts) {
      ({ checked, total } = counts);
    },
    close() {
      clearInterval(timer);
      stream.write("\r\x1b[K");
    },
  };
}
