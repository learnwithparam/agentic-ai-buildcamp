import assert from "node:assert/strict";
import { test } from "node:test";
import { packOf } from "../../scripts/citations-eval";
import type { Answer } from "./agents";
import { LABEL_SECTIONS, TODAY } from "./labels";
import { checkSentence, judgeMessage, numbersIn, passed, quoteFrom, quoteIsVerbatim, readVerdict, sentencesOf, verify, type JudgedSentence, type SupportJudge, type VerifyContext } from "./verifier";

// The Verifier's code checks and its rule for the judge's reply, on real label sections. The judge
// here is a plain function that says what a test tells it to: no model.
const JP = { doc_id: "cardionex-jp-label", section: "2.2" };
const DE = { doc_id: "cardionex-de-smpc", section: "2.2" };
const pack = packOf([JP, DE, { doc_id: "cardionex-uspi-v1", section: "2.2" }], TODAY);
const japan: VerifyContext = { today: TODAY, country: "JP", given: new Set(), asked: "" };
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
  const judge: SupportJudge = async (_pack, sentences) => (asked.push(sentences), new Map(sentences.map((s) => [s.index, { verdict: "supported", gap: "" }] as const)));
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
  const judge: SupportJudge = async () => new Map([[1, { verdict: "contradicted", gap: "a starting dose" }]]);
  assert.deepEqual(await verify(answer, pack, japan, judge), [
    { sentence: 0, ok: false, reason: "not_in_source" },
    { sentence: 1, ok: false, reason: "contradicted", gap: "a starting dose" }
  ]);
});

test("nothing that passed the code checks means no judge call", async () => {
  const judge: SupportJudge = async () => assert.fail("the judge was called");
  const verdict = await verify({ outcome: "answered", sentences: [fact("Start at 15mg once daily.", { ...JP, quote: START })] }, pack, japan, judge);
  assert.equal(verdict[0]!.reason, "number_not_in_quote");
});

test("the judge's reply is read strictly: unknown sentences and labels are dropped", () => {
  const read = readVerdict('{"verdicts":[{"sentence":0,"verdict":"not_in_source","gap":"a maximum dose"},{"sentence":7,"verdict":"supported","gap":""},{"sentence":1,"verdict":"probably","gap":""}]}', new Set([0, 1]));
  assert.deepEqual([...read], [[0, { verdict: "not_in_source", gap: "a maximum dose" }]]);
  assert.equal(readVerdict("not json", new Set([0])).size, 0);
});

test("the question back to the doctor is checked like a sentence: its numbers, then the judge", async () => {
  const asked: JudgedSentence[][] = [];
  const judge: SupportJudge = async (_pack, sentences) => (asked.push(sentences), new Map(sentences.map((s) => [s.index, { verdict: "supported", gap: "" }] as const)));
  const ask = (question: string): Answer => ({ outcome: "follow_up", sentences: [], question });
  assert.deepEqual(await verify(ask("Is she already on 15mg twice daily?"), pack, japan, judge), [{ sentence: 0, ok: false, reason: "number_not_in_quote" }]);
  assert.equal(asked.length, 0, "a question with a number from nowhere is refused before the judge");
  assert.ok(passed(await verify(ask("What is her eGFR?"), pack, japan, judge)));
  assert.deepEqual(asked.map((call) => call.map((s) => s.kind)), [["question"]]);
});

test("a not_in_label sentence may give only numbers the evidence or the doctor gave", () => {
  const absent = (text: string) => ({ text, kind: "not_in_label" as const, evidence: [] });
  assert.equal(checkSentence(absent("The label gives no dose above 75mg."), pack, japan), "number_not_in_quote");
  assert.equal(checkSentence(absent("The label gives no dose above 10mg."), pack, japan), null);
});

test("an answer with nothing checked never passes", () => {
  assert.equal(passed([]), false);
});

// 27 Nov 2026: "wait 36 hours after the last lisinopril dose" was refused 10 of 10 times, and the
// same sentence with "the ACE inhibitor" passed 10 of 10. The doctor had said lisinopril is an ACE
// inhibitor, but the judge never saw the doctor's words, so it read their detail as made up.
test("the judge reads the doctor's own words with the sentences", async () => {
  const heard: string[] = [];
  const judge: SupportJudge = async (_pack, sentences, asked) => (heard.push(asked), new Map(sentences.map((s) => [s.index, { verdict: "supported", gap: "" }] as const)));
  const doctor = "My patient takes lisinopril (an ACE inhibitor).";
  await verify({ outcome: "answered", sentences: [fact(START, { ...JP, quote: START })] }, pack, { ...japan, asked: doctor }, judge);
  assert.deepEqual(heard, [doctor]);
  assert.ok(judgeMessage(pack, [], doctor).startsWith(`The doctor wrote:\n${doctor}\n\n`));
});

// 27 Nov 2026: asked to "draft a reply to Dr. Lee", the Writer could only send bare facts, because
// a greeting is neither a fact nor a not_in_label sentence. A letter line is the third kind: it
// belongs only in a draft, may carry only the doctor's numbers, and the judge reads it for facts.
test("a letter line is checked: only in a draft, only the doctor's numbers, then the judge", async () => {
  const asked: JudgedSentence[][] = [];
  const judge: SupportJudge = async (_pack, sentences) => (asked.push(sentences), new Map(sentences.map((s) => [s.index, { verdict: "supported", gap: "" }] as const)));
  const letter = (text: string) => ({ text, kind: "letter" as const, evidence: [] });
  const draft = (outcome: Answer["outcome"], ...lines: Answer["sentences"]): Answer => ({ outcome, sentences: [letter("Dear Dr. Lee,"), fact(START, { ...JP, quote: START }), ...lines] });
  assert.ok(passed(await verify(draft("draft_for_review"), pack, japan, judge)));
  assert.deepEqual(asked.at(-1)!.map((s) => s.kind), ["letter", "fact"]);
  assert.deepEqual((await verify(draft("answered"), pack, japan, judge))[0], { sentence: 0, ok: false, reason: "letter_outside_draft" });
  assert.equal(checkSentence(letter("Start her at 10mg."), pack, japan), "number_not_in_quote");
  assert.equal(checkSentence(letter("About your patient with an eGFR of 24,"), pack, { ...japan, given: new Set([24]) }), null);
});

// 27 Nov 2026: the desk told a doctor "the maximum daily dose is 40mg". The quote was a bare table
// row, "| Standard Adult HFrEF | 20mg once daily | 40mg once daily |", cut off from the header that
// calls 40mg the target maintenance dose, so neither the Writer nor the judge could see the kind.
test("a table row is one sentence that names its columns, and its quote is still the section's words", () => {
  const text = packOf([{ doc_id: "cardionex-uspi-v2", section: "2.2" }], TODAY)[0]!.text;
  const cut = sentencesOf(text);
  const row = cut.find((s) => s.startsWith("Patient Population: Standard Adult HFrEF"));
  assert.ok(row, cut.join("\n"));
  assert.match(row, /Recommended Starting Dose: 20mg once daily; Target Maintenance Dose: 40mg once daily/);
  assert.ok(!cut.some((s) => s.startsWith("|")), "no bare row, header or rule line is left as a sentence");
  assert.ok(quoteIsVerbatim(quoteFrom(cut, [cut.indexOf(row) + 1]), text));
  assert.ok(!quoteIsVerbatim("Target Maintenance Dose: 80mg once daily", text), "a column name does not make any value verbatim");
});

// 27 Nov 2026: "the US label in force since 2026-09-15 gives 20mg once daily" was refused twice as a
// number not in its quote, and withheld. The date was in the header of the item it cited, which the
// Writer and the judge both read, but the check counted only the quote's numbers.
test("a fact may give the effective date of the item it cites, and no other item's", () => {
  const us = packOf([{ doc_id: "cardionex-uspi-v2", section: "2.3" }, { doc_id: "cardionex-uspi-v3", section: "2.3" }], TODAY);
  const quote = sentencesOf(us[0]!.text)[0]!;
  const usa = { ...japan, country: "US" };
  const cites = (text: string) => fact(text, { doc_id: "cardionex-uspi-v2", section: "2.3", quote });
  assert.equal(checkSentence(cites(`In force since ${us[0]!.effective_date}, take it once daily.`), us, usa), null);
  assert.equal(checkSentence(cites(`In force since ${us[1]!.effective_date}, take it once daily.`), us, usa), "number_not_in_quote");
});

// 27 Nov 2026 security review: the parts of a cited item's date were allowed one by one, so a
// "3" or a "1" anywhere in the sentence passed when the date was 2026-03-01. A date passes only
// when the sentence writes the whole date.
test("only the whole effective date passes, never its parts, and a date respelled in words is a known limit", () => {
  const us = packOf([{ doc_id: "cardionex-uspi-v2", section: "2.3" }], TODAY);
  const quote = sentencesOf(us[0]!.text)[0]!;
  const usa = { ...japan, country: "US" };
  const cites = (text: string) => fact(text, { doc_id: "cardionex-uspi-v2", section: "2.3", quote });
  const [year, month, day] = us[0]!.effective_date.split("-").map(Number) as [number, number, number];
  const stray = [month, day, year].find((n) => !numbersIn(quote).includes(n) && !usa.given.has(n));
  assert.ok(stray !== undefined, "the date has a part the quote lacks");
  assert.equal(checkSentence(cites(`Take ${stray} tablets once daily.`), us, usa), "number_not_in_quote");
  // The code check holds no list of date spellings, in English or any other language.
  const named = new Date(Date.UTC(year, month - 1, day)).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
  assert.equal(checkSentence(cites(`In force since ${named}, take it once daily.`), us, usa), "number_not_in_quote", named);
});

// The same review: a quote was matched against the cut sentences joined into one text, so it
// could run from the end of one table row into the next and pair a dose with another row's
// population. A quote part must sit in the text as written or inside one cut sentence.
test("a quote cannot run across two cut sentences that are not adjacent in the text", () => {
  const table = "| Population | Dose |\n|---|---|\n| Adults | 10mg |\n| Children | 5mg |";
  const cut = sentencesOf(table);
  assert.ok(quoteIsVerbatim(cut[0]!, table));
  assert.ok(!quoteIsVerbatim(`${cut[0]} ${cut[1]!.split(";")[0]}`, table), cut.join(" / "));
});

// HELDOUT-04, 29 Nov 2026: "In XANO-1, 79% of patients..." quoted the right table row and was refused,
// because the 1 of the trial's name was read as a number the row did not hold.
test("a number that is part of a name is not a quantity the quote must hold", () => {
  assert.deepEqual(numbersIn("In XANO-1, 79% of patients on Xanoridel 160 mg"), [79, 160]);
  assert.deepEqual(numbersIn("event EVT-02, a CYP3A4 inhibitor"), []);
  // A range between two numbers is still two numbers.
  assert.deepEqual(numbersIn("titrate 20-40mg"), [20, 40]);
  // Fail closed: only an uppercase code is a name. A dosing interval or a lowercase token is a quantity.
  assert.deepEqual(numbersIn("give it q12h for day-7, then x2"), [12, 7, 2]);
  assert.deepEqual(numbersIn("an SGLT2 inhibitor at 10 mg"), [10]);
  const pack = packOf([{ doc_id: "xanoridel-uspi-v1", section: "14.1" }], TODAY);
  const sentence = { text: "In XANO-1, 79% of patients on Xanoridel 160 mg had a serum uric acid below 6 mg/dL at week 26.", kind: "fact" as const, caution: false, evidence: [{ doc_id: "xanoridel-uspi-v1", section: "14.1", quote: "Treatment arm: Xanoridel 160 mg; Patients: 420; Serum uric acid below 6 mg/dL at week 26: 79%" }] };
  assert.equal(checkSentence(sentence, pack, { today: TODAY, country: "US", given: new Set(), asked: "" }), null);
});

// The Writer names sentences by number and code copies them (quoteFrom), so every quote code can
// build must pass code's own verbatim check. Neighbours on two table rows or two lines failed it
// (issue #153: answers withheld for quote_not_in_section on a quote no model wrote).
test("every quote code builds from a label section passes the verbatim check", () => {
  const failed: string[] = [];
  for (const section of LABEL_SECTIONS) {
    const cut = sentencesOf(section.text);
    for (let n = 1; n < cut.length; n++) {
      for (const pick of [[n], [n, n + 1], [n, n + 2]]) {
        if (pick.some((p) => p > cut.length)) continue;
        if (!quoteIsVerbatim(quoteFrom(cut, pick), section.text)) failed.push(`${section.docId} ${section.section} ${pick.join(",")}`);
      }
    }
  }
  assert.deepEqual(failed.slice(0, 5), []);
});
