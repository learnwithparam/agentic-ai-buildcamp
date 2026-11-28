import assert from "node:assert/strict";
import { test } from "node:test";
import { codeOnlyJudge, labelJudge, readGold, runRow, score, trueAnswers, type RowResult } from "./citations-eval";

// The arithmetic of npm run citations:measure, proven with no model: the judge repeats each row's
// label (--fake), and score() is checked by hand on a small set.
const row = (label: string, reason: RowResult["reason"], verbatim = true): RowResult => ({ id: label, label, reason, verbatim });

test("precision, recall and the verbatim rate, by hand", () => {
  const results = [
    row("supported", null), // passed: right
    row("supported", "not_in_source"), // refused though supported: a false alarm
    row("unsupported", "not_in_source"), // caught by the judge
    row("unsupported", null), // missed
    row("fabricated_quote", "quote_not_in_section", false), // caught by code
    row("wrong_number", "number_not_in_quote") // caught by code
  ];
  const scored = score(results);
  assert.equal(scored.hallucination_precision, 0.75); // 3 of the 4 flagged rows are not supported
  assert.equal(scored.hallucination_recall, 0.75); // 3 of the 4 not-supported rows are flagged
  assert.equal(scored.quote_verbatim_rate, 1); // 5 real quotes, all found; the fabricated one is left out
  assert.deepEqual(scored.by_label.unsupported!.reasons, { not_in_source: 1, passed: 1 });
  assert.deepEqual(scored.misses.map((miss) => miss.label), ["supported", "unsupported"]);
});

test("a real quote the check rejects lowers the verbatim rate", () => {
  assert.equal(score([row("supported", null, true), row("supported", "quote_not_in_section", false)]).quote_verbatim_rate, 0.5);
});

test("over the gold file with the label judge, the code checks alone cost no precision and the judge finds the rest", async () => {
  const rows = readGold();
  assert.equal(rows.length, 132);
  const scored = score(await Promise.all(rows.map((r) => runRow(r, labelJudge(rows)))));
  assert.equal(scored.hallucination_precision, 1);
  assert.equal(scored.hallucination_recall, 1);
  assert.equal(scored.quote_verbatim_rate, 1);
  // The code checks catch every fabricated, wrong-version and wrong-country row without the judge.
  const byCode = { fabricated_quote: "quote_not_in_section", wrong_version: "not_in_force", wrong_country: "wrong_country" };
  for (const [label, reason] of Object.entries(byCode)) assert.deepEqual(Object.keys(scored.by_label[label]!.reasons), [reason], label);
});

// Lesson 21's naive step: the code checks with no judge. Code reads structure, not meaning, so a
// sentence that misreads a real quote with no wrong number passes it. That gap is why the judge exists.
test("code alone, with no judge, misses the sentences that misread a real quote", async () => {
  const rows = readGold();
  const scored = score(await Promise.all(rows.map((r) => runRow(r, codeOnlyJudge))));
  assert.equal(scored.hallucination_precision, 1, "code never refuses a supported sentence");
  assert.ok(scored.hallucination_recall < 1, "code alone catches every unsupported sentence: then the judge would teach nothing");
  assert.ok((scored.by_label.unsupported!.reasons.passed ?? 0) > 0, "some unsupported sentence passes the code checks");
});

test("the ideal answers become checkable sentences: a title is not an ending, a mid-sentence citation is left out, and the doctor's numbers are given", () => {
  const rows = new Map(trueAnswers().map((row) => [row.caseId, row]));
  assert.match(rows.get("ROUTING-07")!.answer.sentences[0]!.text, /^A draft email to Dr\. Lee: in the US/);
  assert.equal(rows.get("TENANCY-04")!.answer.sentences.length, 1, "the sentence with a citation inside it is not checked");
  assert.deepEqual([...rows.get("POSITIVE-02")!.given].sort(), [20, 5.3]);
});
