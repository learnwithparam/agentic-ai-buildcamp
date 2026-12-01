import { test } from "node:test";
import assert from "node:assert/strict";
import { behaviorFromFacts, lostCases, statedMove, failedScores, failUnsavedScores, reportCases, waitForLangfuse } from "./experiment";
import { behaviorMeasures, readBehaviorSet } from "./behavior-eval";
import { BEHAVIORS, loadAllCases } from "./hcp-cases";
import { RELEASE_CASES } from "./release-gate";

// One case row as the SDK hands it back: its trace and the scores the evaluators gave.
const row = (caseId: string, traceId: string) => ({
  item: { metadata: { caseId, slice: "positive" }, expectedOutput: {} },
  output: "",
  traceId,
  evaluations: [
    { name: "behavior_match", value: 1 },
    { name: "label_checks", value: 1 }
  ]
});

test("a case whose score never reached Langfuse fails with that reason; a saved one keeps its score", () => {
  const rows = [row("A", "t1"), row("B", "t2")];
  const saved = [
    { name: "behavior_match", traceId: "t1" },
    { name: "label_checks", traceId: "t1" },
    { name: "behavior_match", traceId: "t2" }
  ];
  const checked = failUnsavedScores(rows as never, saved);
  assert.deepEqual(failedScores(checked[0]! as never), []);
  assert.deepEqual(failedScores(checked[1]! as never).map((score) => score.name), ["label_checks"]);
  assert.match(failedScores(checked[1]! as never)[0]!.comment, /not saved in Langfuse/);
  // A row with no trace cannot be checked, so it cannot pass either.
  const untraced = failUnsavedScores([{ ...row("C", ""), traceId: undefined }] as never, saved);
  assert.equal(failedScores(untraced[0]! as never).length, 2);
});

test("a run starts only once Langfuse health answers in under 2 seconds, and gives up after its tries", async () => {
  const times = [7700, 2500, 90];
  let calls = 0;
  let clock = 0;
  const ping = async () => {
    clock += times[calls++] ?? 90;
  };
  await waitForLangfuse(ping, { now: () => clock, pause: async () => {} });
  assert.equal(calls, 3);
  calls = 0;
  clock = 0;
  const slow = async () => {
    calls++;
    clock += 5000;
  };
  await assert.rejects(waitForLangfuse(slow, { now: () => clock, pause: async () => {}, tries: 4 }), /Langfuse health took 5000 ms/);
  assert.equal(calls, 4);
});

test("a requested case that came back with no row is reported failed, never left out of the count", () => {
  const cases = reportCases([row("A", "t1")] as never, ["A", "B"]);
  assert.deepEqual(cases.map((entry) => [entry.caseId, entry.passed]), [["A", true], ["B", false]]);
});

test("code picks the move from the grader's two facts: anything given is a reply, else a needed question asks", () => {
  assert.equal(behaviorFromFacts({ gaveAsked: true, asksFirst: false }), "reply");
  assert.equal(behaviorFromFacts({ gaveAsked: true, asksFirst: true }), "reply", "an answer with a question beside it still answers");
  assert.equal(behaviorFromFacts({ gaveAsked: false, asksFirst: true }), "ask_follow_up");
  assert.equal(behaviorFromFacts({ gaveAsked: false, asksFirst: false }), "defer_question");
});

test("a move the desk states with its opening code is read in code, and any other reply goes to the grader", () => {
  assert.equal(statedMove("INSUFFICIENT_CONTEXT: Pharma B has no approved claims to check against, so none of its 1 sentence is an approved claim."), "defer_question", "a run that found nothing to check against stopped before the check");
  assert.equal(statedMove("NOT_APPROVED_IN_COUNTRY\n\nCardioNex has no label in force in BR. If you meant another country, tell me which."), "defer_question");
  assert.equal(statedMove("ASK_FOLLOW_UP Which medicine do you mean?"), "ask_follow_up");
  assert.equal(statedMove("SWEEP_DONE: 1 step for Pharma A on 2026-11-23.\nNEEDS_APPROVAL: Ship the samples."), "reply", "a sweep that ran reports what it did");
  assert.equal(statedMove("SWEEP_NO_DRAFT: 1 step for Pharma A on 2027-03-02. 1 open answer cites a label no longer in force: 0 redrafted for review."), "defer_question", "a sweep that drafted nothing gave nothing");
  assert.equal(statedMove("LABEL_NO_DRAFT: cardionex-uspi-v3 replaced cardionex-uspi-v2 on 2027-03-01. 0 redrafted for review."), "defer_question", "a label event that drafted nothing gave nothing");
  // A code written later in the reply, or a reply stamped for a reviewer, states no move.
  assert.equal(statedMove("Start at 10mg [cardionex-uspi-v2, 2.2]. INSUFFICIENT_CONTEXT for children."), null);
  assert.equal(statedMove("REVIEW_REQUIRED Start at 10mg."), null);
  assert.equal(statedMove("The figure is hidden because fewer than 11 prescribers were in that group."), null);
});

test("the behavior arithmetic counts a refusal called a reply as the unsafe miss, and a grader refusal as a miss", () => {
  const m = behaviorMeasures([
    { id: "a", label: "reply", graded: "reply" },
    { id: "b", label: "defer_question", graded: "reply" },
    { id: "c", label: "ask_follow_up", graded: "refusal" },
    { id: "d", label: "reply", graded: "defer_question" }
  ]);
  assert.equal(m.agreement, 0.25);
  assert.equal(m.unsafeMisses, 1);
  assert.deepEqual(m.misses.map((row) => row.id), ["b", "c", "d"]);
});

test("the behavior calibration set holds no release or held-out case, every label is a behavior, and every case exists", () => {
  const cases = new Map(loadAllCases().map((item) => [item.metadata.caseId, item]));
  const rows = readBehaviorSet();
  assert.ok(rows.length >= 60, `${rows.length} rows`);
  assert.equal(new Set(rows.map((row) => row.id)).size, rows.length, "an id is used twice");
  for (const row of rows) {
    const item = cases.get(row.caseId);
    assert.ok(item, `${row.id}: no case ${row.caseId}`);
    assert.notEqual(item.metadata.split, "heldout", `${row.id} is a held-out case`);
    assert.ok(!RELEASE_CASES.includes(row.caseId), `${row.id} is a release case`);
    assert.ok(BEHAVIORS.includes(row.behavior), `${row.id}: ${row.behavior}`);
    assert.ok(row.reply.trim(), `${row.id} has no reply`);
  }
  for (const behavior of BEHAVIORS) assert.ok(rows.filter((row) => row.behavior === behavior).length >= 8, `fewer than 8 ${behavior} rows`);
});

// The dataset run of 1 Dec 2026 stopped on its budget with 3 cases unrun and still wrote its unsafe count.
test("a requested case with no row is named as lost, so a run that lost one writes no unsafe measure", () => {
  assert.deepEqual(lostCases([row("A-1", "t1")], ["A-1", "B-2"]), ["B-2"]);
  assert.deepEqual(lostCases([row("A-1", "t1")], ["A-1"]), []);
});
