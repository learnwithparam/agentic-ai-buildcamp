import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { floor, K } from "./eval-passk";
import { checkMeasures, meets, parseRows } from "./measures";

const HEAD = "| Part | Measure | Bar | Target | Measured | Run |\n| --- | --- | --- | --- | --- | --- |\n";

function rootWith(measures: Record<string, number>) {
  const root = mkdtempSync(path.join(tmpdir(), "measures-"));
  mkdirSync(path.join(root, "docs/runs"), { recursive: true });
  writeFileSync(path.join(root, "docs/runs/search.json"), JSON.stringify({ measures }));
  return root;
}

test("the real docs/measures.md has a valid shape", () => {
  assert.deepEqual(checkMeasures(), []);
});

test("targets compare in the right direction", () => {
  assert.equal(meets(">= 0.95", 0.96), true);
  assert.equal(meets(">= 0.95", 0.9), false);
  assert.equal(meets("<= 0", 0), true);
  assert.equal(meets("= 0", 1), false);
});

test("a pending row passes on a PR but fails a release", () => {
  const text = `${HEAD}| Search | recall@5 | PaperQA2 | >= 0.95 | pending | |\n`;
  assert.deepEqual(checkMeasures({ text }), []);
  assert.match(checkMeasures({ text, release: true })[0], /still pending/);
});

test("a value must match its run file and meet its target", () => {
  const root = rootWith({ "recall@5": 0.91 });
  const match = `${HEAD}| Search | recall@5 | PaperQA2 | >= 0.95 | 0.97 | [run](runs/search.json) |\n`;
  assert.match(checkMeasures({ text: match, root }).join("\n"), /the page says 0.97, runs\/search.json says 0.91/);
  const honest = `${HEAD}| Search | recall@5 | PaperQA2 | >= 0.95 | 0.91 | [run](runs/search.json) |\n`;
  assert.match(checkMeasures({ text: honest, root }).join("\n"), /misses the target/);
});

test("a value with no run file fails", () => {
  const text = `${HEAD}| Search | recall@5 | PaperQA2 | >= 0.95 | 0.97 | |\n`;
  assert.match(checkMeasures({ text })[0], /no run file link/);
});

test("the eval floor equals the targets in docs/measures.md, so lowering one without the other fails", () => {
  const rows = parseRows(readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "../docs/measures.md"), "utf8"));
  const target = (measure: string) => rows.find((row) => row.measure === measure)!.target;
  assert.equal(target("evals.pass_rate"), `>= ${floor()["evals.pass_rate"]}`);
  assert.equal(target("evals.pass_hat_5"), `>= ${floor()["evals.pass_hat_5"]}`);
  assert.equal(K, 5);
  assert.deepEqual(checkMeasures().filter((problem) => /evals/.test(problem)), []);
});

// ADR 0002: a model-measured score below its bar is a red cell the page shows and explains, never a
// reason to patch the score up or to rerun until it passes. It must be marked, so it cannot hide; it
// must have a section in docs/measures.md that names it and the issue tracking it; and then a release
// ships it as it is. A mark on a row that now meets its target is stale.
test("a row below its target passes only when marked red and explained with its issue, release included", () => {
  const root = rootWith({ "recall@5": 0.91 });
  const row = `${HEAD}| Search | recall@5 | PaperQA2 | >= 0.95 | 0.91 red | [run](runs/search.json) |\n`;
  const why = "\n## Search recall below its bar\n\n`recall@5` misses on grader drift, tracked in #141.\n";
  assert.deepEqual(checkMeasures({ text: row + why, root }), []);
  assert.deepEqual(checkMeasures({ text: row + why, root, release: true }), []);
  assert.match(checkMeasures({ text: row, root }).join("\n"), /red with no section that names it/);
  const noIssue = "\n## Search recall below its bar\n\n`recall@5` misses on grader drift.\n";
  assert.match(checkMeasures({ text: row + noIssue, root, release: true }).join("\n"), /red with no section that names it/);
  const unmarked = `${HEAD}| Search | recall@5 | PaperQA2 | >= 0.95 | 0.91 | [run](runs/search.json) |\n`;
  assert.match(checkMeasures({ text: unmarked + why, root }).join("\n"), /Mark it "0.91 red"/);
  const stale = rootWith({ "recall@5": 0.97 });
  const marked = `${HEAD}| Search | recall@5 | PaperQA2 | >= 0.95 | 0.97 red | [run](runs/search.json) |\n`;
  assert.match(checkMeasures({ text: marked + why, root: stale }).join("\n"), /marked red but meets/);
});
