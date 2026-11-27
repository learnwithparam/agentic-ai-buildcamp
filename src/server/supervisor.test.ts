import assert from "node:assert/strict";
import { test } from "node:test";
import { EVIDENCE_GAPS, WRITING_FAULTS, type Verdict } from "./agents";
import { afterVerdict, MAX_TRIES } from "./supervisor";

// No model call: the supervisor's rules are code.

const passed: Verdict = [
  { sentence: 0, ok: true, reason: null },
  { sentence: 1, ok: true, reason: null }
];
const failing = (reason: Verdict[number]["reason"]): Verdict => [{ sentence: 0, ok: true, reason: null }, { sentence: 1, ok: false, reason }];

test("a passed answer is shown, or goes to the reviewer on the review path", () => {
  assert.equal(afterVerdict(passed, 1, "answer"), "shown");
  assert.equal(afterVerdict(passed, 1, "review"), "review");
  // A pass on the last try is still a pass.
  assert.equal(afterVerdict(passed, MAX_TRIES, "answer"), "shown");
});

test("every evidence gap goes back to Research, every writing fault back to the Writer", () => {
  for (const reason of EVIDENCE_GAPS) assert.equal(afterVerdict(failing(reason), 1, "answer"), "research", reason);
  for (const reason of WRITING_FAULTS) assert.equal(afterVerdict(failing(reason), 1, "review"), "writer", reason);
});

test("a gap wins over a fault in the same answer, since a rewrite cannot cite what was never found", () => {
  const both: Verdict = [
    { sentence: 0, ok: false, reason: "contradicted" },
    { sentence: 1, ok: false, reason: "not_retrieved" }
  ];
  assert.equal(afterVerdict(both, 1, "answer"), "research");
});

test("after the last try a failed answer is withheld, on either path", () => {
  assert.equal(afterVerdict(failing("not_retrieved"), MAX_TRIES, "answer"), "withheld");
  assert.equal(afterVerdict(failing("contradicted"), MAX_TRIES, "review"), "withheld");
});
