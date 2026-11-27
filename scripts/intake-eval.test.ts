import assert from "node:assert/strict";
import { test } from "node:test";
import { isRight, tierAccuracy, type Row } from "./intake-eval";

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
