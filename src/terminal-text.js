import { stripVTControlCharacters } from "node:util";
import stringWidth from "fast-string-width";

export function cleanText(value) {
  return stripVTControlCharacters(String(value ?? "")).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
}

export function clipToWidth(line, limit) {
  let width = 0;
  let clipped = "";
  for (const token of line.match(/\x1b\[[0-9;]*m|./gu) || []) {
    if (token.startsWith("\x1b[")) {
      clipped += token;
      continue;
    }
    const cells = stringWidth(token);
    if (width + cells > limit) break;
    width += cells;
    clipped += token;
  }
  return clipped + (line.includes("\x1b[") ? "\x1b[0m" : "");
}

export function padToWidth(text, width) {
  return text + " ".repeat(Math.max(0, width - stringWidth(text)));
}

export function formatElapsed(milliseconds) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}m ${String(seconds % 60).padStart(2, "0")}s`;
}
