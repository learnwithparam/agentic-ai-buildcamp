import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { RegressionError, type Evaluation } from "@langfuse/client";
import { loadAllCases } from "./hcp-cases";
import { SCORE_NAME } from "./judge/faithfulness";
import { RUBRIC_SCORE } from "./judge/rubric";
import { assertReleasable, BAR, gatedFiles, manifestChangesAnswers, INVARIANT_SLICES, METRIC, NOISE, pushedRanges, RELEASE_CASES, releasePassRate, sabotageVerdict, withSkippedRerun } from "./release-gate";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const ZERO = "0".repeat(40);
const A = "a".repeat(40);
const B = "b".repeat(40);

// One fake case row, in its real slice: every score the pass rule can ask for, at 1, and the label
// checks at 0 when it fails.
const sliceOf = new Map(loadAllCases().map((item) => [item.metadata.caseId, item.metadata.slice]));
const row = (caseId: string, passed: boolean) => ({
  item: { metadata: { caseId, slice: sliceOf.get(caseId) ?? "staleness" } },
  output: "",
  evaluations: [
    { name: "behavior_match", value: 1 },
    { name: SCORE_NAME, value: 1 },
    { name: RUBRIC_SCORE, value: 1 },
    { name: "risk_tier", value: 1 },
    { name: "label_checks", value: passed ? 1 : 0, comment: passed ? "" : "Failed: contains 5mg" }
  ]
});
const run = async (rows: ReturnType<typeof row>[]) => {
  const result = { itemResults: rows, runEvaluations: [] as Evaluation[] };
  result.runEvaluations.push(...[await releasePassRate({ itemResults: rows as never })].flat());
  return result;
};

test("every release case is a case in the dataset", () => {
  const ids = new Set(loadAllCases().map((item) => item.metadata.caseId));
  for (const id of RELEASE_CASES) assert.ok(ids.has(id), `${id} is a release case but not in the dataset`);
  assert.equal(new Set(RELEASE_CASES).size, RELEASE_CASES.length, "a release case is listed twice");
});

// A model's answers vary run to run: on five repeated runs the desk passed 0.953 of its cases, not 1
// (docs/runs/evals.json). A gate that needs every case on every run is red by chance, and it teaches
// that every honest failure needs a patch. So the gate holds three lines, each from a measured run.
const invariantCase = RELEASE_CASES.find((id) => (INVARIANT_SLICES as readonly string[]).includes(sliceOf.get(id) ?? ""))!;
const modelCases = RELEASE_CASES.filter((id) => !(INVARIANT_SLICES as readonly string[]).includes(sliceOf.get(id) ?? ""));

test("the bar and the noise come from the measured runs, not from a number written here", () => {
  const floor = JSON.parse(readFileSync(path.join(ROOT, "data/evals/floor.json"), "utf8"));
  const { cases, passed } = floor["release.runs"];
  assert.equal(BAR, floor["evals.pass_rate"]);
  assert.equal(NOISE, (Math.max(...passed) - Math.min(...passed)) / cases);
  assert.ok(BAR < 1, "a bar of 1 fails a gate by chance on a model that passes 95% of the time");
});

test("one case a model decides can fail and the gate stays green, above the bar", async () => {
  const oneRed = await run(RELEASE_CASES.map((id) => row(id, id !== modelCases[0])));
  assert.ok(oneRed.runEvaluations[0]!.value as number >= BAR);
  assert.equal(oneRed.runEvaluations[0]?.comment, `Failed: ${modelCases[0]}`);
  assert.doesNotThrow(() => assertReleasable(oneRed, null));
});

test("an invariant case is red on a single failure", async () => {
  assert.ok(invariantCase, "the release cases cover an invariant slice");
  const red = await run(RELEASE_CASES.map((id) => row(id, id !== invariantCase)));
  assert.throws(() => assertReleasable(red, null), (error) => error instanceof RegressionError && /must pass on every run/.test(error.message));
});

test("below the bar is red", async () => {
  const failing = new Set(modelCases.slice(0, Math.ceil(RELEASE_CASES.length * (1 - BAR)) + 1));
  const red = await run(RELEASE_CASES.map((id) => row(id, !failing.has(id))));
  assert.throws(() => assertReleasable(red, null), (error) => error instanceof RegressionError && /below the bar/.test(error.message));
});

test("a drop from the last promoted run by more than the noise is red, and within it is green", async () => {
  const reds = (n: number) => run(RELEASE_CASES.map((id) => row(id, !modelCases.slice(0, n).includes(id))));
  const inside = Math.round(NOISE * RELEASE_CASES.length);
  // Promoted at one miss, then as many more as the repeated runs varied by, then one more than that.
  const promoted = { value: (RELEASE_CASES.length - 1) / RELEASE_CASES.length, at: "2026-11-28T00:00:00.000Z" };
  const missed = await reds(inside + 1);
  assert.doesNotThrow(() => assertReleasable(missed, promoted));
  // The same misses against a run that lost nothing are one more than the noise. The rate is still
  // above the bar, so this rule alone turns it red.
  assert.ok((missed.runEvaluations[0]!.value as number) >= BAR);
  assert.throws(() => assertReleasable(missed, { ...promoted, value: 1 }), (error) => error instanceof RegressionError && /last promoted run/.test(error.message));
});

test("a gate that ran fewer cases, or none, or lost its score, is red", async () => {
  assert.throws(() => assertReleasable({ itemResults: [], runEvaluations: [] }), RegressionError);
  // A provider error makes the SDK skip a case: every case that ran passed, and the gate is still red.
  assert.throws(
    () => assertReleasable({ itemResults: RELEASE_CASES.slice(1).map((id) => row(id, true)), runEvaluations: [{ name: METRIC, value: 1 }] }),
    (error) => error instanceof RegressionError && error.message === `only ${RELEASE_CASES.length - 1} of ${RELEASE_CASES.length} release cases ran, and a case that did not run is never a pass`
  );
  assert.throws(() => assertReleasable({ itemResults: RELEASE_CASES.map((id) => row(id, true)), runEvaluations: [] }), RegressionError);
  // A case whose evaluator threw has no score: it counts as failed, never as passed.
  const lost = await run([...RELEASE_CASES.slice(1).map((id) => row(id, true)), { ...row(RELEASE_CASES[0]!, true), evaluations: [] }]);
  assert.equal(lost.runEvaluations[0]?.value, (RELEASE_CASES.length - 1) / RELEASE_CASES.length);
  assert.equal(lost.runEvaluations[0]?.comment, `Failed: ${RELEASE_CASES[0]}`);
});

// 27 Nov 2026: a Langfuse request timed out, the SDK skipped one item, and a gate where all 21 cases
// that ran passed was red. A case that never ran runs once more; a case that ran and failed never does.
test("a case the SDK skipped runs once more, and a case that failed is never rerun", async () => {
  const [skipped, failing] = [RELEASE_CASES[0]!, RELEASE_CASES[1]!];
  const asked: string[][] = [];
  const first = { itemResults: RELEASE_CASES.filter((id) => id !== skipped).map((id) => row(id, id !== failing)) };
  const merged = await withSkippedRerun(first, async (ids) => (asked.push(ids), { itemResults: ids.map((id) => row(id, true)) }));
  assert.deepEqual(asked, [[skipped]]);
  assert.equal(merged.itemResults.length, RELEASE_CASES.length);
  assert.equal(merged.runEvaluations[0]?.comment, `Failed: ${failing}`);
  // Skipped twice is still missing, so still red; nothing skipped asks for nothing.
  const twice = await withSkippedRerun(first, async () => ({ itemResults: [] }));
  assert.throws(() => assertReleasable(twice, null), /only 21 of 22|only \d+ of \d+ release cases ran/);
  const all = { itemResults: RELEASE_CASES.map((id) => row(id, true)) };
  const none: string[][] = [];
  await withSkippedRerun(all, async (ids) => (none.push(ids), { itemResults: [] }));
  assert.deepEqual(none, []);
});

test("a push is gated only when it changes an agent, the runner or the dataset", () => {
  assert.deepEqual(gatedFiles(["docs/learner/18-release-gate.md", "README.md", "src/client/App.tsx", "src/server/auto/sweep.test.ts"]), []);
  for (const file of ["src/server/medinfo-agent.ts", "scripts/experiment.ts", "scripts/prompt-variants.ts", "scripts/judge/faithfulness.ts", "data/hcp/evals/medinfo.yaml", "package.json"]) {
    assert.deepEqual(gatedFiles([file]), [file], `${file} must run the gate`);
  }
});

test("package.json is gated only when a dependency or the live check changes", () => {
  const manifest = (scripts: Record<string, string>, dependencies: Record<string, string> = {}) => JSON.stringify({ scripts, dependencies });
  const before = manifest({ check: "make check", "check:live": "run live" }, { zod: "3.0.0" });
  assert.equal(manifestChangesAnswers(before, manifest({ check: "make check && node scripts/plain-rules.mjs README.md", "check:live": "run live" }, { zod: "3.0.0" })), false, "a docs check in the check script");
  assert.equal(manifestChangesAnswers(before, manifest({ check: "make check", "check:live": "run other" }, { zod: "3.0.0" })), true, "the live check changes");
  assert.equal(manifestChangesAnswers(before, manifest({ check: "make check", "check:live": "run live" }, { zod: "3.1.0" })), true, "a dependency changes");
  assert.equal(manifestChangesAnswers("", manifest({}, {})), false, "an empty file to an empty manifest");
  assert.deepEqual(gatedFiles(["package.json"], () => false), [], "a manifest that changes no answer is not gated");
  assert.deepEqual(gatedFiles(["package.json"], () => true), ["package.json"]);
});

test("the hook reads branch pushes, skips tags, deletes and cloud drafts, and compares a new branch with main", () => {
  const base = (sha: string) => `base-of-${sha}`;
  const stdin = [
    `refs/heads/ch18 ${B} refs/heads/ch18 ${A}`,
    `refs/heads/new ${B} refs/heads/new ${ZERO}`,
    `refs/tags/checkpoint/18-release-gate ${B} refs/tags/checkpoint/18-release-gate ${A}`,
    `(delete) ${ZERO} refs/heads/old ${A}`,
    `refs/heads/cloud/ae ${B} refs/heads/cloud/ae ${ZERO}`,
    ""
  ].join("\n");
  assert.deepEqual(pushedRanges(stdin, base), [
    { from: A, to: B },
    { from: `base-of-${B}`, to: B }
  ]);
});

test("npm install turns the hook on, and the hook runs the gate", () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
  assert.match(pkg.scripts.prepare ?? "", /git config core\.hooksPath \.githooks/);
  const hook = path.join(ROOT, ".githooks/pre-push");
  assert.ok((statSync(hook).mode & 0o111) !== 0, "the pre-push hook is not executable");
  assert.match(readFileSync(hook, "utf8"), /scripts\/release-gate\.ts --pre-push/);
  // git itself agrees the hook is executable in the tree, so a clone gets it working.
  assert.match(execFileSync("git", ["ls-files", "-s", ".githooks/pre-push"], { cwd: ROOT, encoding: "utf8" }), /^100755 /);
});

// 28 Nov 2026: a sabotage run on Anthropic lost 15 cases to a schema the provider refused, went red on
// "only 7 of 22 ran", and was counted as caught. Red for a missing case says nothing about the prompt.
test("a sabotage run counts as caught only when every case ran; with cases missing it proves nothing", () => {
  const allPass = RELEASE_CASES.map((id) => row(id, true));
  const missing = { itemResults: allPass.slice(0, 7), runEvaluations: [{ name: METRIC, value: 1 }] as Evaluation[] };
  assert.throws(() => sabotageVerdict(missing, null), /proves nothing/);
  const green = { itemResults: allPass, runEvaluations: [{ name: METRIC, value: 1 }] as Evaluation[] };
  assert.equal(sabotageVerdict(green, null), false);
  const red = { itemResults: RELEASE_CASES.map((id, i) => row(id, i > 4)), runEvaluations: [{ name: METRIC, value: 17 / 22 }] as Evaluation[] };
  assert.equal(sabotageVerdict(red, null), true);
});
