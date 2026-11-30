import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readLabelRows, summarizeLabels } from "./eval-calibration";
import { measureJudge } from "./eval-judge";
import { SCRIPT_BUDGETS } from "../src/server/ops/spend";

const consensus = summarizeLabels(readLabelRows()).consensus;

// The judge's agreement is its own run: a label change re-measures the judge alone, never the
// five-run demo set that evals:measure pays for.
test("the judge measure writes judge_agreement from the judge's verdicts on the consensus rows", async () => {
  const out = path.join(mkdtempSync(path.join(tmpdir(), "judge-")), "judge.json");
  const wrong = consensus[0]!.id;
  // A scripted judge: the consensus label on every row but one. No model is called.
  const run = await measureJudge(async (row) => (row.id === wrong ? !row.label : row.label), { out, commit: "abc123", now: new Date("2026-01-01T00:00:00Z") });
  const written = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(written, JSON.parse(JSON.stringify(run)));
  assert.equal(written.judged, consensus.length);
  assert.equal(written.measures["evals.judge_agreement"], Math.round((1000 * (consensus.length - 1)) / consensus.length) / 1000);
  assert.deepEqual(written.disagreements.map((d: { id: string }) => d.id), [wrong]);
  assert.equal(written.commit, "abc123");
});

test("the judge measure has its own budget", () => {
  assert.ok(SCRIPT_BUDGETS.judge.calls >= 2 * consensus.length, "one judge call per row, with room for a retry each");
});

test("the judge measure stops when its run is over budget", async () => {
  const { budgetedRun, OverBudget } = await import("../src/server/ops/spend");
  const ledger = path.join(mkdtempSync(path.join(tmpdir(), "judge-")), "spend.jsonl");
  let judged = 0;
  // A budget of no calls: the check before the first row refuses it.
  const run = budgetedRun({ script: "judge-test", budget: { calls: 0, costUsd: 0 }, ledger }, () =>
    measureJudge(async (row) => {
      judged += 1;
      return row.label;
    }, { commit: "abc123" })
  );
  await assert.rejects(run, OverBudget);
  assert.equal(judged, 0);
});
