import assert from "node:assert/strict";
import { test } from "node:test";
import { measures, packHit, packRecall, type Row } from "./research-eval";

// No model call: how npm run research:measure scores the packs Research returned.

const row = (answering: string[], pack: string[], finished = true, steps = 2): Row => ({ id: "r", kind: "direct", answering, pack, missing: [], finished, steps, costUsd: 0 });

test("a pack hits when it holds one answering section, and recall counts them up to five", () => {
  assert.equal(packHit(row(["a 1", "b 2"], ["b 2", "c 3"])), 1);
  assert.equal(packHit(row(["a 1"], ["c 3"])), 0);
  assert.equal(packRecall(row(["a 1", "b 2"], ["b 2"])), 0.5);
  assert.equal(packRecall(row(["a", "b", "c", "d", "e", "f"], ["a", "b", "c", "d", "e"])), 1);
});

test("a question with no answering section counts for finished and steps, never for the pack scores", () => {
  const scores = measures([row(["a 1"], ["a 1"]), row([], [], false, 4)]);
  assert.deepEqual(scores, { "research.pack_hit": 1, "research.pack_recall": 1, "research.finished": 0.5, "research.steps": 3 });
});
