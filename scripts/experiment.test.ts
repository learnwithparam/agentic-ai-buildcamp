import { test } from "node:test";
import assert from "node:assert/strict";
import { failedScores, failUnsavedScores, reportCases, waitForLangfuse } from "./experiment";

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
