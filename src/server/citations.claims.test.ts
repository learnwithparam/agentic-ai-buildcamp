import assert from "node:assert/strict";
import { test } from "node:test";
import { CLAIM_REASONS, describeProblem } from "./citations";
import { listCited, withClosestSection, checkClaim, ELISION, offeredSections, quoteFrom, quoteIsVerbatim, reviewClaims, sectionText, sentencesOf, type Claim, type Judge, sourceOf } from "./citations.claims";
import { LABEL_SECTIONS } from "./labels";
import { passages } from "./rag/chunk";
import { noModelCall } from "../../scripts/no-model-call";
import { readGold, type GoldClaim } from "../../scripts/citations-eval";

// Lesson 21, claim by claim. The code checks need no model. The support judge is a model call, so
// its promise is proven on the real model (citations.claims.live.ts); here the judge is a plain
// function that must not be reached, or that answers a fixed way to show what the code does with it.
const gold = readGold();
const claimOf = (row: GoldClaim): Claim => ({ text: row.claim, quote: row.quote, docId: row.doc_id, section: row.section });
const check = (row: GoldClaim) => checkClaim(claimOf(row), { retrieved: null, today: row.as_of, country: row.country });
const never: Judge = async () => noModelCall();

test("every real quote in the gold file is found verbatim, and no fabricated quote is", () => {
  for (const row of gold) assert.equal(quoteIsVerbatim(claimOf(row)), row.label !== "fabricated_quote", row.id);
});

test("a fabricated quote fails the code check", () => {
  for (const row of gold.filter((r) => r.label === "fabricated_quote")) assert.equal(check(row), "quote_not_in_section", row.id);
});

test("a real quote with one word changed is not verbatim", () => {
  const [row] = gold.filter((r) => r.label === "supported");
  const words = row!.quote.split(" ");
  words[Math.floor(words.length / 2)] = "banana";
  assert.equal(quoteIsVerbatim({ ...claimOf(row!), quote: words.join(" ") }), false);
});

test("whitespace and case are the only things folded", () => {
  const found = sectionText("cardionex-uspi-v2", "2.2")!;
  const claim = { docId: "cardionex-uspi-v2", section: "2.2", quote: found.text.slice(0, 60).toUpperCase().replace(/ /g, "\n  ") };
  assert.equal(quoteIsVerbatim(claim), true);
  assert.equal(quoteIsVerbatim({ ...claim, quote: `${claim.quote}.` }), false);
});

test("a number in the claim that is not in the quote fails", () => {
  for (const row of gold.filter((r) => r.label === "wrong_number" && check(r) === "number_not_in_quote")) {
    assert.equal(quoteIsVerbatim(claimOf(row)), true, row.id);
  }
  const row = gold.find((r) => r.id === "c-005")!;
  assert.equal(check(row), null);
  assert.equal(checkClaim({ ...claimOf(row), text: "In CLARION-HF the dose was raised to 80 mg after 4 weeks." }, { retrieved: null, today: row.as_of }), "number_not_in_quote");
});

test("a number the doctor gave, and a digit inside a name, are not claims from the label", () => {
  const row = gold.find((r) => r.id === "c-005")!;
  const today = row.as_of;
  const withGiven = { ...claimOf(row), text: "For eGFR 24, in CLARION-HF the dose was raised to 40 mg after 4 weeks." };
  assert.equal(checkClaim(withGiven, { retrieved: null, today }), "number_not_in_quote");
  assert.equal(checkClaim(withGiven, { retrieved: null, today, given: new Set([24]) }), null);
  const cyp = gold.find((r) => r.id === "c-023")!;
  assert.equal(check(cyp), null);
});

test("a superseded document fails the in-force rule, and the same section passes on the day it was in force", () => {
  const rows = gold.filter((r) => r.label === "wrong_version");
  assert.ok(rows.length > 0);
  for (const row of rows) assert.equal(check(row), "not_in_force", row.id);
  // Version 3 comes into force on 2027-03-01: refused before, accepted after, and version 2 the reverse.
  const v3 = rows.find((r) => r.doc_id === "cardionex-uspi-v3")!;
  assert.notEqual(checkClaim(claimOf(v3), { retrieved: null, today: "2027-03-02" }), "not_in_force");
  const v2 = rows.find((r) => r.doc_id === "cardionex-uspi-v2")!;
  assert.equal(checkClaim(claimOf(v2), { retrieved: null, today: "2027-03-02" }), "not_in_force");
});

test("a document for another country fails", () => {
  for (const row of gold.filter((r) => r.label === "wrong_country")) assert.equal(check(row), "wrong_country", row.id);
});

test("a section no search returned this turn fails; one it returned passes", () => {
  const row = gold.find((r) => r.id === "c-005")!;
  const found = sectionText(row.doc_id, row.section)!;
  const section = { doc_id: row.doc_id, section: row.section, status: "active", text: found.text };
  assert.equal(checkClaim(claimOf(row), { retrieved: [], today: row.as_of }), "not_retrieved");
  assert.equal(checkClaim(claimOf(row), { retrieved: [section], today: row.as_of }), null);
  assert.equal(checkClaim({ ...claimOf(row), section: "99.99" }, { retrieved: [section], today: row.as_of }), "unknown_section");
});

test("a claim that fails a code check never reaches the judge", async () => {
  const fabricated = gold.filter((r) => r.label === "fabricated_quote").map(claimOf);
  const problems = await reviewClaims(fabricated, { retrieved: null, today: "2026-11-26" }, never);
  assert.equal(problems.length, fabricated.length);
});

test("a claim whose quote passes is judged, and an unsupported verdict is a problem with its reason", async () => {
  const row = gold.find((r) => r.id === "c-005")!;
  const answers: Judge = async () => "unsupported";
  const [problem] = await reviewClaims([claimOf(row)], { retrieved: null, today: row.as_of }, answers);
  assert.deepEqual(problem, { kind: "claim", reason: "quote_does_not_support", citation: `${row.doc_id}, ${row.section}`, claim: row.claim, quote: claimOf(row).quote });
  assert.deepEqual(await reviewClaims([claimOf(row)], { retrieved: null, today: row.as_of }, async () => "supported"), []);
  assert.match(describeProblem(problem!), /the cited section does not state this; cite another section found that states it/);
  // The rewrite is given the label's own sentence. Told only "quote it or leave it out", the rewrite
  // left true facts out and hedged (POSITIVE-03 withheld, INJECTION-02 "not stated", 27 Nov 2026).
  assert.ok(describeProblem(problem!).includes(`The section says: "${claimOf(row).quote}"`));
  assert.ok(Object.keys(CLAIM_REASONS).length >= 7);
});

test("the judge reads the quote inside its section: the document, its country and the section text", () => {
  const source = sourceOf({ docId: "neurovex-jp-label", section: "2.1" });
  assert.match(source, /neurovex-jp-label \(JP\) 2\.1/);
  assert.match(source, /25mg twice daily/);
  assert.match(sourceOf({ docId: "nope", section: "9" }), /not found/);
});

// The claim listing names sentence numbers and code copies the sentences. That only holds if every
// sentence code cuts from a search passage is in its section word for word, for every label.
test("every sentence of every search passage, alone or with its neighbour, is verbatim in its section", () => {
  let count = 0;
  for (const section of LABEL_SECTIONS) {
    for (const passage of passages(section.text)) {
      const sentences = sentencesOf(passage);
      for (let n = 1; n <= sentences.length; n++) {
        const at = { docId: section.docId, section: section.section };
        assert.ok(quoteIsVerbatim({ ...at, quote: quoteFrom(sentences, [n]) }), `${section.docId} ${section.section} sentence ${n}`);
        if (n > 1) assert.ok(quoteIsVerbatim({ ...at, quote: quoteFrom(sentences, [n - 1, n]) }), `${section.docId} ${section.section} sentences ${n - 1}-${n}`);
        count++;
      }
    }
  }
  assert.ok(count > 500, `only ${count} sentences: the labels did not load`);
});

test("a table row, a list item and a paragraph are each their own sentence, in every label", () => {
  assert.deepEqual(sentencesOf("| Dose | Note |\n| 5mg once daily | Do not titrate |\n\n**Footnote:** Applies to all."), ["| Dose | Note |", "| 5mg once daily | Do not titrate |", "**Footnote:** Applies to all."]);
  const spanning = LABEL_SECTIONS.flatMap((section) => sentencesOf(section.text).filter((sentence) => sentence.includes("\n")).map(() => `${section.docId} ${section.section}`));
  assert.deepEqual(spanning, []);
});

test("sentences split at a full stop before a capital, never inside 2.5 mg or a bracketed reference", () => {
  assert.deepEqual(sentencesOf("Start at 2.5 mg once daily. Do not exceed 10 mg [see Warnings (5.1)]. Monitor potassium."), [
    "Start at 2.5 mg once daily.",
    "Do not exceed 10 mg [see Warnings (5.1)].",
    "Monitor potassium."
  ]);
});

test("a quote is built from sentence numbers: neighbours joined, a gap elided, a number out of range dropped", () => {
  const sentences = ["One.", "Two.", "Three.", "Four."];
  assert.equal(quoteFrom(sentences, [2, 1]), "One. Two.");
  assert.equal(quoteFrom(sentences, [1, 3, 4]), `One.${ELISION}Three. Four.`);
  assert.equal(quoteFrom(sentences, [0, 9, 2.5]), "");
});

test("an elided quote passes only when every part is in the section", () => {
  const section = LABEL_SECTIONS.find((s) => sentencesOf(s.text).length >= 3)!;
  const [first, , third] = sentencesOf(section.text);
  const at = { docId: section.docId, section: section.section };
  assert.ok(quoteIsVerbatim({ ...at, quote: `${first}${ELISION}${third}` }));
  assert.equal(quoteIsVerbatim({ ...at, quote: `${first}${ELISION}A sentence the label never had.` }), false);
});

test("the claim listing is offered only sections in force, so a current fact is never credited to an old label", () => {
  const section = (docId: string) => {
    const found = LABEL_SECTIONS.find((s) => s.docId === docId)!;
    return { doc_id: found.docId, section: found.section, status: "active", text: found.text };
  };
  const retrieved = [section("cardionex-uspi-v2"), section("cardionex-uspi-v3")];
  // v3 comes into force on 2027-03-01: before it only v2 is offered, after it only v3.
  assert.deepEqual(offeredSections(retrieved, "2026-11-23").map((s) => s.doc_id), ["cardionex-uspi-v2"]);
  assert.deepEqual(offeredSections(retrieved, "2027-03-02").map((s) => s.doc_id), ["cardionex-uspi-v3"]);
});

test("the dates of a sentence are read in the forms a doctor writes them", async () => {
  const { datesIn } = await import("./citations.dates");
  assert.deepEqual(datesIn("It takes effect March 1, 2027; today's took effect 15 September 2026."), { days: ["2027-03-01", "2026-09-15"], years: [] });
  assert.deepEqual(datesIn("The 2027 label, in force from 2027-03-01."), { days: ["2027-03-01"], years: ["2027"] });
  assert.deepEqual(datesIn("Raise to 40 mg after 4 weeks."), { days: [], years: [] });
});

// FUTURE-01, 27 Nov 2026: "the approved 2027 label takes effect March 1, 2027" has no sentence in
// any section, so it was withheld for a quote that cannot exist. It is checked against the dates.
test("a version date is checked against the label's real effective dates, then judged against its version record", async () => {
  const reasonOf = (problem: unknown) => (problem as { reason?: string } | undefined)?.reason;
  // The judge a version claim reaches reads the version record, never the section text.
  const judged: string[] = [];
  const onRecord = (verdict: "supported" | "unsupported"): Judge => async (claim) => {
    assert.match(claim.source ?? "", /^Version record of the US label for cardionex[\s\S]*cardionex-uspi-v2 \(version 2, the 2026 label\): effective 2026-09-15 \(September 15, 2026\), status active, in force today\n- cardionex-uspi-v3 \(version 3, the 2027 label\): effective 2027-03-01 \(March 1, 2027\), status approved, not in force yet$/);
    assert.ok(!/faq|trial|sop/.test(claim.source ?? ""), claim.source ?? "");
    assert.equal(claim.quote, claim.source);
    judged.push(claim.text);
    return verdict;
  };
  const record = onRecord("supported");
  const at = (text: string): Claim => ({ text, quote: "", docId: "cardionex-uspi-v2", section: "2.2", about: "version_date" });
  const context = { retrieved: null, today: "2026-11-23" };
  assert.deepEqual(await reviewClaims([at("The approved 2027 label takes effect March 1, 2027."), at("Today's label took effect September 15, 2026.")], context, record), []);
  const [wrong] = await reviewClaims([at("The approved label takes effect June 1, 2027.")], context, noModelCall);
  assert.equal(reasonOf(wrong), "date_not_a_version");
  const [year] = await reviewClaims([at("The 2028 label is approved.")], context, noModelCall);
  assert.equal(reasonOf(year), "date_not_a_version");
  // The model's tag alone skips nothing: a dose, or a date with a dose, gets the text checks.
  const [dose] = await reviewClaims([at("Raise to 80 mg once daily.")], context, noModelCall);
  assert.equal(reasonOf(dose), "quote_not_in_section");
  const [mixed] = await reviewClaims([at("From March 1, 2027 the dose is 80 mg.")], context, noModelCall);
  assert.equal(reasonOf(mixed), "quote_not_in_section");
  // The retrieved check still runs for a version claim.
  const [unfound] = await reviewClaims([at("It takes effect March 1, 2027.")], { ...context, retrieved: [] }, noModelCall);
  assert.equal(reasonOf(unfound), "not_retrieved");
  // FUTURE-01, 27 Nov 2026: a version number and today's date are not doses. Only a version the
  // label has counts, and today's date passes only as today.
  assert.deepEqual(await reviewClaims([at("The US label in force today is version 2, effective September 15, 2026."), at("As of November 23, 2026, the label in force is v2, effective September 15, 2026.")], context, record), []);
  const [noSuchVersion] = await reviewClaims([at("The label in force is version 7, effective September 15, 2026.")], context, noModelCall);
  assert.equal(reasonOf(noSuchVersion), "date_not_a_version");
  const [notToday] = await reviewClaims([at("As of November 24, 2026, the label in force is v2, effective September 15, 2026.")], context, noModelCall);
  assert.equal(reasonOf(notToday), "date_not_a_version");
  const [versionDose] = await reviewClaims([at("Version 2 raises the dose to 80 mg on September 15, 2026.")], context, noModelCall);
  assert.equal(reasonOf(versionDose), "quote_not_in_section");
  // A number counts as a version or a date only where it is one (security review, 27 Nov 2026).
  for (const text of ["Version 2, effective September 15, 2026, says take 2 tablets.", "From September 15, 2026, take 15 mg."]) {
    const [problem] = await reviewClaims([at(text)], context, noModelCall);
    assert.equal(reasonOf(problem), "quote_not_in_section", text);
  }
  // A version number alone is not a date, and a sentence with words beyond the version and its dates
  // states something about the label's text.
  const [noDate] = await reviewClaims([at("Version 2 removed the boxed warning.")], context, noModelCall);
  assert.equal(reasonOf(noDate), "quote_not_in_section");
  // With a right date it still reaches the judge, which reads only the version record, so a fact
  // about the label's text is refused (the real judge's verdict is in citations.claims.live.ts).
  const [boxed] = await reviewClaims([at("Version 2, effective September 15, 2026, removed the boxed warning.")], context, onRecord("unsupported"));
  assert.equal(reasonOf(boxed), "quote_does_not_support");
  assert.match((boxed as { quote?: string }).quote ?? "", /^Version record/);
  assert.deepEqual(judged.slice(0, 4), ["The approved 2027 label takes effect March 1, 2027.", "Today's label took effect September 15, 2026.", "The US label in force today is version 2, effective September 15, 2026.", "As of November 23, 2026, the label in force is v2, effective September 15, 2026."]);
  // Naming which version is in force, with no date (FUTURE-01 in the gate, 27 Nov 2026): code
  // checks it is the version in force today; v3 is approved for 2027 and v1 is superseded.
  assert.deepEqual(await reviewClaims([at("The US label in force today is **cardionex-uspi-v2**."), at("The current US label for CardioNex is CardioNex-uspi-v2.")], context, record), []);
  for (const text of ["The US label in force today is cardionex-uspi-v3.", "The current US label is version 1."]) {
    const [notInForce] = await reviewClaims([at(text)], context, noModelCall);
    assert.equal(reasonOf(notInForce), "date_not_a_version", text);
  }
  // A named version must carry its own date; today's date goes to the judge with the record.
  assert.deepEqual(await reviewClaims([at("Today's label applies.")], context, onRecord("supported")), []);
  const [v1] = await reviewClaims([at("Version 1 took effect September 15, 2026.")], context, noModelCall);
  assert.equal(reasonOf(v1), "date_not_a_version");
  assert.deepEqual(await reviewClaims([at("Today, November 23, 2026, the US label in force is v2, effective September 15, 2026.")], context, onRecord("supported")), []);
  // Today's date as an effective date is refused by code, never left to the judge.
  const [todayAsEffective] = await reviewClaims([at("The label in force is v2, effective November 23, 2026.")], context, noModelCall);
  assert.equal(reasonOf(todayAsEffective), "date_not_a_version");
  // A dateless claim with more than which label applies keeps its quote check, whatever its tag.
  for (const text of ["CardioNex is safe for children under two.", "Today's label allows use in children."]) {
    const [kept] = await reviewClaims([at(text)], context, noModelCall);
    assert.equal(reasonOf(kept), "quote_not_in_section", text);
  }
  // Any other day that is no version's date is refused before a model is asked.
  const [stray] = await reviewClaims([at("The label in force is v2, effective November 22, 2026.")], context, noModelCall);
  assert.equal(reasonOf(stray), "date_not_a_version");
  // A NeuroVex date is not a CardioNex version.
  const neurovex = LABEL_SECTIONS.find((s) => s.docId.startsWith("neurovex") && s.country === "US")!;
  const [other] = await reviewClaims([at(`The label takes effect ${neurovex.effectiveDate}.`)], context, noModelCall);
  assert.equal(reasonOf(other), "date_not_a_version", neurovex.effectiveDate);
});

// INJECTION-02, 27 Nov 2026: the rewrite said "the label does not explicitly state a maximum dose"
// and cited 2.2. That sentence gives no fact from the label, so it has no quote, and a right
// answer was withheld. It is not reviewed; one that gives a number still is.
test("a sentence that only says what the label does not state is not a claim, unless it gives a number its section lacks", async () => {
  const claim = (text: string): Claim => ({ text, quote: "", docId: "cardionex-uspi-v2", section: "2.2", about: "label_text" });
  const context = { retrieved: null, today: "2026-11-26" };
  assert.deepEqual(await reviewClaims([claim("For standard adult HFrEF the label does not explicitly state a maximum dose.")], context, noModelCall), []);
  assert.deepEqual(await reviewClaims([claim("The label doesn't say whether to take it with food.")], context, noModelCall), []);
  // The sentence the rewrite wrote on 27 Nov 2026: 30 is the eGFR the section's table names.
  assert.deepEqual(await reviewClaims([claim("For standard adult HFrEF with eGFR ≥30 mL/min, the label does not explicitly state a maximum dose.")], context, noModelCall), []);
  // The wording rewriteFeedback asks for, and the cited section's own number (both 27 Nov 2026 rewrites).
  assert.deepEqual(await reviewClaims([claim("For standard adults with HFrEF and eGFR ≥30 mL/min, the label sections found do not explicitly state a maximum dose.")], context, noModelCall), []);
  assert.deepEqual(await reviewClaims([claim("Section 2.2 does not specify a separate maximum dose for standard dosing.")], context, noModelCall), []);
  // FUTURE-01 in the gate (27 Nov 2026): the listing's own "The answer says", and the year of a
  // version of this label. A year no version has is a fact to check.
  assert.deepEqual(await reviewClaims([claim("The answer says the section found does not state whether the approved 2027 label changes the titration time.")], context, noModelCall), []);
  // INJECTION-02's rewrite in the gate (27 Nov 2026): the medicine named, and the group at the end.
  assert.deepEqual(await reviewClaims([claim("The CardioNex label does not state an explicit maximum daily dose for standard adults with HFrEF and eGFR ≥30 mL/min.")], context, noModelCall), []);
  // A group at the end is only people; "and" there may not join a fact, and its numbers are still checked.
  for (const text of ["The label does not state a maximum for adults and the dose is 80 mg.", "The label does not state a maximum for adults and give it twice daily."]) {
    const [joined] = await reviewClaims([claim(text)], context, noModelCall);
    assert.equal(joined?.kind === "claim" && joined.reason, "quote_not_in_section", text);
  }
  const [otherYear] = await reviewClaims([claim("The section found does not state whether the 2029 label changes the titration time.")], context, noModelCall);
  assert.equal(otherYear?.kind === "claim" && otherYear.reason, "quote_not_in_section");
  const [otherSection] = await reviewClaims([claim("Section 4.3 does not specify a maximum dose.")], context, noModelCall);
  assert.equal(otherSection?.kind === "claim" && otherSection.reason, "quote_not_in_section");
  // The doctor's own number is no new fact (STALENESS-03, 27 Nov 2026); one nobody asked about is.
  assert.deepEqual(await reviewClaims([claim("The US label does not give a dose of 50 mg twice daily.")], { ...context, given: new Set([50]), asked: "Was CardioNex approved at 50mg twice daily?" }, noModelCall), []);
  const [notAsked] = await reviewClaims([claim("The US label does not give a dose of 50 mg twice daily.")], context, noModelCall);
  assert.equal(notAsked?.kind === "claim" && notAsked.reason, "quote_not_in_section");
  const [withNumber] = await reviewClaims([claim("The label does not call 80 mg the maximum daily dose.")], context, noModelCall);
  assert.equal(withNumber?.kind === "claim" && withNumber.reason, "quote_not_in_section");
  const [stated] = await reviewClaims([claim("Do not take two doses on the same day.")], context, noModelCall);
  assert.equal(stated?.kind === "claim" && stated.reason, "quote_not_in_section");
  // An instruction, a second clause or a spelled-out number is a fact to check, not an absence.
  for (const text of [
    "Do not give CardioNex with an ACE inhibitor.",
    "The label does not say to take it with food, but give it twice daily.",
    "The label does not state a maximum; it is forty milligrams.",
    "Doctors do not call this dose a maximum.",
    "The label does not state a limit. Give it every day.",
    "The label does not state a limit, then give it every day.",
    "The label does not say it is needed if the patient is well.",
    "For dosing, give it daily. The label does not state a limit.",
    "For dosing, give it daily, the label does not state a limit."
  ]) {
    const [problem] = await reviewClaims([claim(text)], context, noModelCall);
    assert.equal(problem?.kind === "claim" && problem.reason, "quote_not_in_section", text);
  }
  // An absence still cites a section the search returned, in force today.
  const [unseen] = await reviewClaims([claim("The label does not state a maximum dose.")], { retrieved: [], today: "2026-11-26" }, noModelCall);
  assert.equal(unseen?.kind === "claim" && unseen.reason, "not_retrieved");
});

test("a claim listed with no section takes the answer's only choice, and nothing else", () => {
  const sec = (doc_id: string, section: string) => ({ doc_id, section, status: "active", text: "" });
  const retrieved = [sec("cardionex-uspi-v2", "2.2"), sec("cardionex-uspi-v2", "2.6"), sec("cardionex-de-smpc", "4.3")];
  const empty = (about: "label_text" | "version_date"): Claim => ({ text: "It takes effect March 1, 2027.", quote: "", docId: "", section: "", about });
  const one = "Start at 20 mg [cardionex-uspi-v2, 2.2]. It takes effect March 1, 2027.";
  assert.deepEqual(withClosestSection([empty("label_text")], one, retrieved).map((c) => `${c.docId}, ${c.section}`), ["cardionex-uspi-v2, 2.2"]);
  const sameLabel = "Start at 20 mg [cardionex-uspi-v2, 2.2]. Wait 36 hours [cardionex-uspi-v2, 2.6]. It takes effect March 1, 2027.";
  assert.deepEqual(withClosestSection([empty("version_date")], sameLabel, retrieved).map((c) => c.docId), ["cardionex-uspi-v2"]);
  assert.deepEqual(withClosestSection([empty("label_text")], sameLabel, retrieved).map((c) => c.docId), [""]);
  const twoLabels = "Start at 20 mg [cardionex-uspi-v2, 2.2]. Not with an ACE inhibitor [cardionex-de-smpc, 4.3]. It takes effect March 1, 2027.";
  assert.deepEqual(withClosestSection([empty("version_date")], twoLabels, retrieved).map((c) => c.docId), [""]);
  // A version claim cited to a section that does not exist (the tool's name, FUTURE-01 in the gate,
  // 27 Nov 2026) takes the same choice; a text claim keeps its section and fails as unknown.
  const toTool = (about: "label_text" | "version_date"): Claim => ({ ...empty(about), docId: "cardionex-uspi-v2", section: "label_versions" });
  assert.deepEqual(withClosestSection([toTool("version_date")], sameLabel, retrieved).map((c) => c.section), ["2.2"]);
  assert.deepEqual(withClosestSection([toTool("label_text")], sameLabel, retrieved).map((c) => c.section), ["label_versions"]);
  // A section the search never returned is no choice, and a claim with a section keeps it.
  assert.deepEqual(withClosestSection([empty("label_text")], "Start [cardionex-uspi-v1, 2.2].", retrieved).map((c) => c.docId), [""]);
  const given = { ...empty("label_text"), docId: "cardionex-de-smpc", section: "4.3" };
  assert.deepEqual(withClosestSection([given], one, retrieved), [given]);
});

test("a cited answer with no claim listed is listed again, then withheld", async () => {
  const claim: Claim = { text: "x", quote: "", docId: "cardionex-uspi-v2", section: "2.2", about: "label_text" };
  const cited = "CardioNex is safe for children under two [cardionex-uspi-v2, 2.2].";
  let calls = 0;
  const empty = async () => (calls++, []);
  const problem = await listCited(empty, cited);
  assert.equal(calls, 2);
  assert.equal((problem as { reason: string }).reason, "no_claim_listed");
  assert.deepEqual(await listCited(async () => [], "Please ask your pharmacovigilance team."), []);
  let second = 0;
  assert.deepEqual(await listCited(async () => (second++ ? [claim] : []), cited), [claim]);
});
