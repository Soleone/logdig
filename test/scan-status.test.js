import test from "node:test";
import assert from "node:assert/strict";
import { createScanStatus } from "../src/scan-status.js";

function terminal(options = {}) {
  return { isTTY: true, columns: 80, output: "", write(text) { this.output += text; }, ...options };
}

test("the history scan counts files on one line and erases it", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 0 });
  const stream = terminal();
  const scan = createScanStatus({ stream, term: "xterm" });
  assert.match(stream.output, /Reading session history · 00m 00s/);
  scan.onFiles({ checked: 1204, total: 5300 });
  t.mock.timers.tick(12_000);
  assert.match(stream.output, /1,204 of 5,300 files · 00m 12s/);
  assert.doesNotMatch(stream.output, /\n/);
  scan.close();
  assert.ok(stream.output.endsWith("\r\x1b[K"));
  const finished = stream.output;
  t.mock.timers.tick(1000);
  assert.equal(stream.output, finished);
});

test("the history scan stays silent when output is redirected, dumb, or disabled", () => {
  for (const [stream, options] of [[terminal({ isTTY: false }), {}], [terminal(), { term: "dumb" }], [terminal(), { enabled: false }]]) {
    const scan = createScanStatus({ stream, term: "xterm", ...options });
    scan.onFiles({ checked: 1, total: 1 });
    scan.close();
    assert.equal(stream.output, "");
  }
});
