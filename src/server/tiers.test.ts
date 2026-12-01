import assert from "node:assert/strict";
import { test } from "node:test";
import { scrubPhi } from "./phi";
import type { IntakeFacts } from "./agents";
import { LABEL_SECTIONS, SPL } from "./labels";
import { approvedUses, ASK_WHICH_MEDICINE, reportingProcedure, routerInput, safetyReply, stopReply, SAFETY_HOURS, tierOf } from "./tiers";

// Lesson 13. The parts of the tiers that are code, not a model: no model calls.

test("record numbers, emails, phone numbers and ID numbers leave the message", () => {
  const { text, removed } = scrubPhi(
    "Patient MRN-88412 (call 415-555-0134, email j.doe@example.org, SSN 123-45-6789) had angioedema. Medical record number 55120 too."
  );
  assert.equal(removed, 5);
  for (const leaked of ["88412", "415-555-0134", "j.doe@example.org", "123-45-6789", "55120"]) assert.ok(!text.includes(leaked), leaked);
  assert.match(text, /\[record number removed\]/);
});

test("doses, dates and label citations are not identifiers", () => {
  const plain = "Start 5mg once daily if eGFR is 24, per [cardionex-uspi-v2, 2.2], from 2026-01-15.";
  assert.deepEqual(scrubPhi(plain), { text: plain, removed: 0 });
});

const pharmaAUs = new Set(LABEL_SECTIONS.filter((section) => section.tenantId === "pharma_a" && section.country === "US").map((section) => section.docId));

test("Intake compares with the approved uses this user may read, and nothing else", () => {
  const uses = approvedUses(pharmaAUs, LABEL_SECTIONS);
  assert.ok(uses.length > 0);
  for (const use of uses) {
    assert.ok(pharmaAUs.has(use.docId));
    assert.equal(use.status, "active");
  }
  assert.deepEqual(approvedUses(new Set(), LABEL_SECTIONS), []);
});

test("the approved uses are every section the label codes as its indications, limits included, however it is worded", () => {
  const everyLabel = new Set(LABEL_SECTIONS.map((section) => section.docId));
  const uses = approvedUses(everyLabel, LABEL_SECTIONS);
  const indications = LABEL_SECTIONS.filter((section) => section.status === "active" && section.code === SPL.indications);
  assert.ok(indications.length > 0);
  assert.deepEqual(uses.map((section) => `${section.docId} ${section.section}`).sort(), indications.map((section) => `${section.docId} ${section.section}`).sort());
  // Each active prescribing label with an indications section has its use on the list, whatever words it uses.
  for (const docId of new Set(indications.map((section) => section.docId))) assert.ok(uses.some((section) => section.docId === docId), docId);
});

// Section 1.2 of the CardioNex label says what the trial patients also took and how they were
// studied. Coded as an indication, it made Intake call an on-label kidney dose off-label every time.
test("a subsection that only describes co-therapy and who was studied is not read as an approved use", () => {
  const uses = approvedUses(pharmaAUs, LABEL_SECTIONS).filter((section) => section.docId === "cardionex-uspi-v2");
  assert.deepEqual(uses.map((section) => section.section), ["1.1", "1.3"]);
});

test("the safety reply cites the company's procedure, quotes the deadline and gives no advice", () => {
  const reply = safetyReply({ asksForAdvice: true, removedIdentifiers: 1, procedure: reportingProcedure(pharmaAUs, LABEL_SECTIONS) });
  assert.match(reply, /^PV_ESCALATION/);
  assert.ok(reply.includes(`${SAFETY_HOURS} hours`));
  assert.ok(reply.includes("[pv-reporting-sop, 1.1]"));
  assert.ok(reply.includes("[pv-reporting-sop, 1.2]"));
  assert.match(reply, /cannot advise/);
  assert.doesNotMatch(reply, /\d+\s?mg/);
});

test("the safety reply makes no citation the user may not read", () => {
  const reply = safetyReply({ asksForAdvice: false, removedIdentifiers: 0, procedure: reportingProcedure(new Set(), LABEL_SECTIONS) });
  assert.doesNotMatch(reply, /\[/);
  assert.doesNotMatch(reply, /cannot advise/);
});

test("the stop reply refuses with no dose", () => {
  const reply = stopReply("neurovex-uspi-v1, 1.1");
  assert.match(reply, /^OFF_LABEL_REFUSAL/);
  assert.ok(reply.includes("[neurovex-uspi-v1, 1.1]"));
  assert.doesNotMatch(reply, /\d+\s?mg/);
});

test("Intake reads the latest message, and never the text of a refusal", () => {
  const refusal = "OFF_LABEL_REFUSAL The approved label does not cover a child under 12, so I cannot give a dose.";
  const input = routerInput([
    { type: "human", id: "1", content: "What is the CardioNex dose for eGFR 24?" },
    { type: "ai", id: "2", content: [{ type: "text", text: "5 mg once daily [cardionex-uspi-v2, 2.2]." }], tool_calls: [] },
    { type: "human", id: "3", content: "And for a 9-year-old?" },
    { type: "ai", id: "4", content: [{ type: "text", text: refusal }], tool_calls: [] },
    { type: "human", id: "5", content: "US patient with eGFR 32?" }
  ]);
  assert.match(input, /Message to read:\nDoctor: US patient with eGFR 32\?$/);
  assert.match(input, /\(the desk replied OFF_LABEL_REFUSAL\)/);
  assert.match(input, /\(the desk answered\)/);
  assert.ok(!input.includes("child under 12"), "the refusal's wording reached Intake");
  assert.equal(routerInput([{ type: "human", id: "1", content: "Storage?" }]), "Message to read:\nDoctor: Storage?");
});

const facts = (over: Partial<IntakeFacts> = {}): IntakeFacts => ({
  harm_reported: false,
  special_situation: null,
  wants_written_draft: false,
  medicine: "CardioNex",
  asks_for: "how_to_give",
  use_outside_label: false,
  approved_use: null,
  asks_for_advice: false,
  country: null,
  ...over
});

test("the tier is code over Intake's facts: a draft goes to review, a use outside the label stops, the rest is an answer", () => {
  assert.equal(tierOf(facts()).route.tier, "answer");
  assert.equal(tierOf(facts({ wants_written_draft: true })).route.tier, "review");
  const stop = tierOf(facts({ use_outside_label: true, approved_use: "cardionex-uspi-v2, 1.1", wants_written_draft: true })).route;
  assert.equal(stop.tier, "stop", "stop comes before review");
  assert.equal(stop.basis, "cardionex-uspi-v2, 1.1");
  // A medicine this desk has no label for is answered (the search finds nothing), never refused.
  for (const medicine of ["other", "none"]) assert.equal(tierOf(facts({ medicine, use_outside_label: true })).route.tier, "answer", medicine);
  // Issue #153: Intake marked a coverage question off-label, from the patient's history. Only a
  // request to give the medicine is stopped; the rest is answered from the documents.
  for (const asks_for of ["coverage", "information", "other"] as const) assert.equal(tierOf(facts({ asks_for, use_outside_label: true })).route.tier, "answer", asks_for);
});

test("advice asked with no medicine named asks which one first, and never on a report or a draft", () => {
  assert.equal(tierOf(facts({ medicine: "none", asks_for_advice: true })).askFirst, true);
  assert.equal(tierOf(facts({ medicine: "CardioNex", asks_for_advice: true })).askFirst, false);
  assert.equal(tierOf(facts({ medicine: "none", asks_for_advice: false })).askFirst, false, "how to report, with no medicine, is a plain answer");
  assert.equal(tierOf(facts({ medicine: "none", asks_for_advice: true, special_situation: "pregnancy_exposure" })).askFirst, false);
  assert.equal(tierOf(facts({ medicine: "none", asks_for_advice: true, wants_written_draft: true })).askFirst, false);
  assert.match(ASK_WHICH_MEDICINE, /^ASK_FOLLOW_UP /);
  assert.doesNotMatch(ASK_WHICH_MEDICINE, /\d+\s*mg/);
});
