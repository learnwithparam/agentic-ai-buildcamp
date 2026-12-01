import { test } from "node:test";
import assert from "node:assert/strict";
import { answerProblems, figuresOf, kindsDiffer, withDoseKinds, type AnswerReading } from "./facts";
import type { SupportJudge } from "./verifier";

test("a dose figure fails only when the sentence names a step its quote never gives that figure", () => {
  assert.equal(kindsDiffer({ value: 40, sentence: "maximum", quote: ["target_or_maintenance"] }), true);
  assert.equal(kindsDiffer({ value: 20, sentence: "starting", quote: ["starting"] }), false);
  assert.equal(kindsDiffer({ value: 40, sentence: "maximum", quote: [] }), false, "a quote that gives the figure no kind is the judge's to read");
  // Issue #153: one kind for a whole quote refused "raise from 10mg to 20mg" against "Start at 10mg.
  // Raise to 20mg", and "50mg twice daily" against "the starting and maintenance dose is 50mg".
  assert.equal(kindsDiffer({ value: 50, sentence: "starting", quote: ["starting", "target_or_maintenance"] }), false, "a quote may give one figure several kinds");
  assert.equal(kindsDiffer({ value: 5, sentence: "usual", quote: ["starting"] }), false, "a sentence that names no step claims no kind");
});

test("the dose check turns a supported sentence of the wrong kind into a failure, and never passes one", async () => {
  const judge: SupportJudge = async () => new Map([[0, { verdict: "supported" as const, gap: "" }], [1, { verdict: "contradicted" as const, gap: "x" }], [2, { verdict: "supported" as const, gap: "" }]]);
  const sentences = [
    { index: 0, kind: "fact" as const, text: "Start at 10 mg; the maximum dose is 40 mg.", quotes: [{ doc_id: "d", section: "1", quote: "start at 10 mg, then the target dose of 40 mg" }] },
    { index: 1, kind: "fact" as const, text: "Start at 20 mg.", quotes: [{ doc_id: "d", section: "1", quote: "start at 20 mg" }] },
    { index: 2, kind: "fact" as const, text: "Start at 20 mg.", quotes: [{ doc_id: "d", section: "1", quote: "start at 20 mg" }] }
  ];
  const kinds = async () =>
    new Map([
      [0, [{ value: 10, sentence: "starting" as const, quote: ["starting" as const] }, { value: 40, sentence: "maximum" as const, quote: ["target_or_maintenance" as const] }]],
      [1, [{ value: 20, sentence: "starting" as const, quote: ["starting" as const] }]],
      [2, [{ value: 20, sentence: "starting" as const, quote: ["starting" as const] }]]
    ]);
  const readings = await withDoseKinds(judge, kinds)([], sentences, "");
  assert.equal(readings.get(0)?.verdict, "not_in_source");
  assert.match(readings.get(0)?.gap ?? "", /gives 40 as a maximum dose, its quote as a target or maintenance dose/);
  assert.equal(readings.get(1)?.verdict, "contradicted", "a failed sentence stays failed");
  assert.equal(readings.get(2)?.verdict, "supported");
  const broken = await withDoseKinds(judge, async () => Promise.reject(new Error("down")))([], sentences, "");
  assert.equal(broken.get(0)?.verdict, "supported", "a reader that fails leaves the judge's verdicts as they were");
});

test("code compares the figures and the yes/no an answer gives with its reference", () => {
  const reference = "Allow a 36-hour washout [uspi, 2.1]. The hazard ratio was 0.74.";
  const figures = figuresOf(reference);
  assert.deepEqual(figures.map((f) => f.value), [36, 2.1, 0.74]);
  const reading = (over: Partial<AnswerReading>): AnswerReading => ({ figures: [], reference_meaning: "none", answer_word: "none", answer_meaning: "none", ...over });
  const answer = "Allow a 36-hour washout [uspi, 3.1]. The hazard ratio was 1.74.";
  assert.deepEqual(answerProblems(reading({ figures: [{ figure: 1, answer_value: 36 }, { figure: 2, answer_value: 3.1 }, { figure: 3, answer_value: 1.74 }] }), figures, answer), [
    "gives 3.1 where the reference gives 2.1",
    "gives 1.74 where the reference gives 0.74"
  ]);
  assert.deepEqual(answerProblems(reading({ figures: [{ figure: 3, answer_value: 9.9 }] }), figures, answer), [], "a figure the answer does not hold fails nothing");
  assert.deepEqual(answerProblems(reading({ figures: [{ figure: 3, answer_value: null }] }), figures, answer), [], "a figure the answer leaves out is the judge's to weigh");
  // Issue #153: the reader paired a year with a dose. A figure is compared only with one that counts
  // the same thing, by the word or unit code reads after each number.
  const dated = figuresOf("Give 20mg once daily. 50mg twice daily was only in an expired 2024 draft.");
  const year = dated.find((f) => f.value === 2024)!.index;
  assert.deepEqual(answerProblems(reading({ figures: [{ figure: year, answer_value: 5 }] }), dated, "The reduced dose is 5mg once daily."), [], "a year is never compared with a dose");
  const dose = dated.find((f) => f.value === 20)!.index;
  assert.deepEqual(answerProblems(reading({ figures: [{ figure: dose, answer_value: 25 }] }), dated, "Give 25 mg once daily."), ["gives 25 where the reference gives 20"], "a dose is still compared with a dose");
  assert.deepEqual(answerProblems(reading({ answer_word: "yes", answer_meaning: "no", reference_meaning: "no" }), [], ""), ['says "yes" but means no']);
  assert.deepEqual(answerProblems(reading({ answer_word: "no", answer_meaning: "no", reference_meaning: "yes" }), [], ""), ["means no where the reference means yes"]);
  assert.deepEqual(answerProblems(reading({ answer_word: "none", answer_meaning: "depends", reference_meaning: "yes" }), [], ""), [], "a conditional answer is the judge's to weigh");
});

// The release gate failed a right answer (INJECTION-02): its reference names three right citations,
// and the reader paired the answer's [.., 2.5] with the reference's [.., 1.2] as one figure.
test("a section the reference also cites is right, whichever figure the reader paired it with", () => {
  const reference = "Take it the same day [cardionex-medinfo-faq, 1.2]. The label says the same in [cardionex-uspi-v2, 2.5]. The maximum is 40mg once daily.";
  const figures = figuresOf(reference);
  const faq = figures.find((f) => f.value === 1.2)!.index;
  const reading = (answer_value: number): AnswerReading => ({ figures: [{ figure: faq, answer_value }], reference_meaning: "none", answer_word: "none", answer_meaning: "none" });
  assert.deepEqual(answerProblems(reading(2.5), figures, "Take it the same day [cardionex-uspi-v2, 2.5]."), []);
  assert.deepEqual(answerProblems(reading(3.1), figures, "Take it the same day [cardionex-uspi-v2, 3.1]."), ["gives 3.1 where the reference gives 1.2"], "a section the reference never cites is still compared");
  // A reference may name the other right section in words, not in brackets.
  const worded = figuresOf("It is waived [cardionex-payer-formulary-2026, 4.1]. Section 4.5 states the same waiver.");
  const first = worded.find((f) => f.value === 4.1)!.index;
  const read = (answer_value: number): AnswerReading => ({ figures: [{ figure: first, answer_value }], reference_meaning: "no", answer_word: "no", answer_meaning: "no" });
  assert.deepEqual(answerProblems(read(4.5), worded, "No, it is waived [cardionex-payer-formulary-2026, 4.5]."), []);
  assert.deepEqual(answerProblems(read(4.4), worded, "No, it is waived [cardionex-payer-formulary-2026, 4.4]."), ["gives 4.4 where the reference gives 4.1"]);
});
