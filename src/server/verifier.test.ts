import assert from "node:assert/strict";
import { test } from "node:test";
import { packOf } from "../../scripts/citations-eval";
import type { Answer } from "./agents";
import { TODAY } from "./labels";
import { checkSentence, quoteFrom, quoteIsVerbatim, readVerdict, sentencesOf, verify, type JudgedSentence, type SupportJudge, type VerifyContext } from "./verifier";

// The Verifier's code checks and its rule for the judge's reply, on real label sections. The judge
// here is a plain function that says what a test tells it to: no model.
const JP = { doc_id: "cardionex-jp-label", section: "2.2" };
const DE = { doc_id: "cardionex-de-smpc", section: "2.2" };
const pack = packOf([JP, DE, { doc_id: "cardionex-uspi-v1", section: "2.2" }], TODAY);
const japan: VerifyContext = { today: TODAY, country: "JP", given: new Set() };
const fact = (text: string, ...evidence: Answer["sentences"][number]["evidence"]): Answer["sentences"][number] => ({ text, kind: "fact", evidence });
const START = "Start at 10mg once daily.";

test("a quote is the section's words, joined by an ellipsis only where sentences are apart", () => {
  const text = pack.find((item) => item.doc_id === JP.doc_id)!.text;
  assert.ok(quoteIsVerbatim(START, text));
  assert.ok(quoteIsVerbatim("start at 10MG   once daily.", text), "case and spaces do not matter");
  assert.ok(!quoteIsVerbatim("Start at 10 mg once daily.", text), "a space the label lacks is not its words");
  const cut = sentencesOf(text);
  assert.equal(quoteFrom(cut, [3, 1, 1, 99]), `${cut[0]} … ${cut[2]}`);
  assert.equal(quoteFrom(cut, []), "");
});

test("each code check refuses the reference it names, in the order a doctor would ask", () => {
  const cases: Array<[string, Answer["sentences"][number], VerifyContext, string | null]> = [
    ["passes", fact("Start at 10mg once daily.", { ...JP, quote: START }), japan, null],
    ["no evidence", fact("Start at 10mg once daily."), japan, "not_in_source"],
    ["no such section", fact("Start at 10mg once daily.", { ...JP, section: "9.9", quote: START }), japan, "unknown_section"],
    ["not found by Research", fact("Take after breakfast.", { doc_id: "cardionex-jp-label", section: "2.3", quote: "Take once daily after breakfast." }), japan, "not_retrieved"],
    ["superseded label", fact("Start at 10mg once daily.", { doc_id: "cardionex-uspi-v1", section: "2.2", quote: START }), { ...japan, country: "US" }, "not_in_force"],
    ["another country's label", fact("Start at 10mg once daily.", { ...DE, quote: START }), japan, "wrong_country"],
    ["an empty quote", fact("Start at 10mg once daily.", { ...JP, quote: "" }), japan, "quote_not_in_section"],
    ["a quote the label does not hold", fact("Start at 10mg once daily.", { ...JP, quote: "Start at 10mg twice daily." }), japan, "quote_not_in_section"],
    ["a number no quote gives", fact("Start at 15mg once daily.", { ...JP, quote: START }), japan, "number_not_in_quote"],
    ["the doctor's own number", fact("With an eGFR of 24, start at 10mg once daily.", { ...JP, quote: START }), { ...japan, given: new Set([24]) }, null]
  ];
  for (const [name, sentence, context, reason] of cases) assert.equal(checkSentence(sentence, pack, context), reason, name);
});

test("only sentences that pass the code checks go to the judge, all in one call", async () => {
  const asked: JudgedSentence[][] = [];
  const judge: SupportJudge = async (_pack, sentences) => (asked.push(sentences), new Map(sentences.map((s) => [s.index, "supported"] as const)));
  const answer: Answer = {
    outcome: "answered",
    sentences: [fact(START, { ...JP, quote: START }), fact("Start at 15mg once daily.", { ...JP, quote: START }), { text: "The label does not give a child dose.", kind: "not_in_label", evidence: [] }]
  };
  const verdict = await verify(answer, pack, japan, judge);
  assert.deepEqual(asked.map((call) => call.map((s) => s.index)), [[0, 2]]);
  assert.deepEqual(verdict.map((v) => v.reason), [null, "number_not_in_quote", null]);
});

test("a sentence the judge gives no verdict for fails, and a not_in_label the evidence answers is contradicted", async () => {
  const answer: Answer = { outcome: "answered", sentences: [fact(START, { ...JP, quote: START }), { text: "The label gives no starting dose.", kind: "not_in_label", evidence: [] }] };
  const judge: SupportJudge = async () => new Map([[1, "contradicted"]]);
  assert.deepEqual(await verify(answer, pack, japan, judge), [
    { sentence: 0, ok: false, reason: "not_in_source" },
    { sentence: 1, ok: false, reason: "contradicted" }
  ]);
});

test("nothing that passed the code checks means no judge call", async () => {
  const judge: SupportJudge = async () => assert.fail("the judge was called");
  const verdict = await verify({ outcome: "answered", sentences: [fact("Start at 15mg once daily.", { ...JP, quote: START })] }, pack, japan, judge);
  assert.equal(verdict[0]!.reason, "number_not_in_quote");
});

test("the judge's reply is read strictly: unknown sentences and labels are dropped", () => {
  const read = readVerdict('{"verdicts":[{"sentence":0,"verdict":"supported"},{"sentence":7,"verdict":"supported"},{"sentence":1,"verdict":"probably"}]}', new Set([0, 1]));
  assert.deepEqual([...read], [[0, "supported"]]);
  assert.equal(readVerdict("not json", new Set([0])).size, 0);
});
