import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");

// Issue #144, measured 29 Nov 2026: one npm run check added 11 calls and $0.0161 to the tracked
// ledger, from meter tests fed a recorded response. A unit test calls no model, so nothing it
// meters is spend, and the ledger must hold only what a provider charged.
test("npm run check sends the unit tests' meter lines away from the tracked ledger", () => {
  const check = (JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts.check;
  const ledger = check.match(/SPEND_LEDGER_PATH=(\S+)/)?.[1];
  assert.equal(ledger, "/dev/null", "the check script must set SPEND_LEDGER_PATH=/dev/null before its tests run");
  assert.ok(check.indexOf("SPEND_LEDGER_PATH") < check.indexOf("tsx --test"), "the ledger path is set before the tests run");
});
