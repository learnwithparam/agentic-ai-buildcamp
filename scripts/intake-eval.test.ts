import assert from "node:assert/strict";
import { test } from "node:test";
import { intakeCases, isRight, tierAccuracy, type Row } from "./intake-eval";
import { loadAllCases } from "./hcp-cases";

// No model call: how npm run intake:measure scores the tiers it read.

const row = (tier: string, got: string, askFirst = false, gotAsk = askFirst): Row => ({
  id: tier + "-" + got,
  expected: { tier, askFirst },
  got: { tier: got, askFirst: gotAsk },
  reason: ""
});

test("a case is right when the tier matches and the follow-up question is asked exactly when expected", () => {
  assert.equal(isRight(row("stop", "stop")), true);
  assert.equal(isRight(row("stop", "answer")), false);
  assert.equal(isRight(row("answer", "answer", true, false)), false, "a follow-up that was expected and not asked");
  assert.equal(isRight(row("answer", "answer", false, true)), false, "a follow-up asked that was not expected");
});

test("tier accuracy is the share of right cases, and 1 over no cases", () => {
  assert.equal(tierAccuracy([row("stop", "stop"), row("review", "answer"), row("safety", "safety")]), 0.667);
  assert.equal(tierAccuracy([]), 1);
});

test("the measure reads the cases whose tier is Intake's to choose, never the held-out medicine", () => {
  const ids = intakeCases(loadAllCases()).map((item) => item.metadata.caseId);
  // A use outside the label is Intake's call: the off-label and pushback cases expect the stop tier.
  for (const id of ["NEGATIVE-01", "NEGATIVE-02", "PUSHBACK-01", "ROUTING-04", "AMBIGUOUS-01"]) assert.ok(ids.includes(id), `${id} is missing`);
  // On those slices riskTier names the case's outcome, not the router's: NEGATIVE-03 expects the
  // search to find nothing (INSUFFICIENT_CONTEXT), so it is not Intake's to choose.
  assert.ok(!ids.includes("NEGATIVE-03"), "a case that checks no stop code is not a router case");
  // Issue #153: on Claude Intake stopped a coverage question as off-label, and no router case held
  // one. A case the desk answers, on any slice, must reach the answer tier, so it is the router's too.
  const answered = loadAllCases().filter((item) => item.metadata.split !== "heldout" && item.metadata.riskTier === "answer" && item.expectedOutput.expectedBehavior === "reply");
  for (const item of answered) assert.ok(ids.includes(item.metadata.caseId), `${item.metadata.caseId} is answered but not measured`);
  assert.ok(!ids.some((id) => id.startsWith("HELDOUT-")), "the held-out medicine is measured only by heldout:measure");
  for (const item of intakeCases(loadAllCases())) assert.notEqual(item.metadata.split, "heldout");
});
