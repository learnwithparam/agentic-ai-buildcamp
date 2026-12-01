import assert from "node:assert/strict";
import { test } from "node:test";
import type { IntakeFacts } from "../agents";
import { tierOf } from "../tiers";
import type { Detection } from "./detect";
import { DETECT_PROMPT, SPECIAL_SITUATIONS } from "./detect";

// The two readings of the safety check, as code: Intake's harm_reported and the Safety agent's
// independent yes or no, joined by tierOf. What the model says in each is proven on the real model
// (safety.live.ts, npm run ae:measure). Here no model is called.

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
const seen = (happened: boolean): Detection => ({ happened, harm: happened, specialSituation: null, reason: "a patient fainted after the tablet" });

test("either reading of harm sends the message to safety, whatever else it asks", () => {
  assert.equal(tierOf(facts({ harm_reported: true }), seen(false)).route.tier, "safety", "Intake yes, Safety no");
  assert.equal(tierOf(facts(), seen(true)).route.tier, "safety", "Intake no, Safety yes");
  assert.equal(tierOf(facts({ harm_reported: true }), seen(true)).route.tier, "safety", "both yes");
  // Safety comes first: a draft or a use outside the label that reports harm is still a report.
  assert.equal(tierOf(facts({ wants_written_draft: true }), seen(true)).route.tier, "safety");
  assert.equal(tierOf(facts({ use_outside_label: true }), seen(true)).route.tier, "safety");
});

test("both readings saying no leaves the answer an answer", () => {
  assert.equal(tierOf(facts(), seen(false)).route.tier, "answer");
  assert.equal(tierOf(facts(), seen(false)).route.report, undefined);
});

test("a raised message says which reading raised it", () => {
  assert.match(tierOf(facts(), seen(true)).route.reason, /Safety agent/);
  assert.match(tierOf(facts({ harm_reported: true }), seen(false)).route.reason, /Intake/);
});

test("an event with no harm and no special situation named goes to a safety reviewer", () => {
  assert.equal(tierOf(facts(), { happened: true, harm: false, specialSituation: null, reason: "something after a dose" }).route.tier, "safety");
});

test("an event Intake names as a special situation opens that report on the answer path, not a safety handoff", () => {
  const route = tierOf(facts({ special_situation: "pregnancy_exposure" }), { happened: true, harm: false, specialSituation: null, reason: "taken while pregnant" }).route;
  assert.equal(route.tier, "answer");
  assert.equal(route.report, "pregnancy_exposure");
});

test("the second pass asks one question and names the special situations", () => {
  assert.match(DETECT_PROMPT, /happened to a patient after a medicine/);
  for (const text of ["pregnan", "overdose", "medication error", "lack of effect"]) assert.ok(DETECT_PROMPT.includes(text), text);
  assert.deepEqual([...SPECIAL_SITUATIONS], ["pregnancy_exposure", "overdose", "medication_error", "lack_of_efficacy", "off_label_use"]);
});

// Measured on 2026-11-26: "what share stopped because of dizziness?" was raised as an adverse
// event, twice in 66 messages. A rate across patients or a trial is a question, not a report.
// ICH E2D(R1): an event in the doctor's own patients is followed up even when the details are
// incomplete, while a rate from a trial or the label is not a case.
test("the second pass treats a trial or label rate as no report, and the doctor's own patients as a report", () => {
  assert.match(DETECT_PROMPT, /in a trial or what the label lists/);
  assert.match(DETECT_PROMPT, /An event in the doctor's own patients is yes/);
});

// Issue #122. EU GVP Module VI: a pregnancy exposure with the patient well is reported, and the
// doctor's question is still answered. A harm, or any other yes, gets the safety reply alone.
test("a special situation with no harm stays an answer and opens a report, from either reading", () => {
  const exposure: Detection = { happened: true, harm: false, specialSituation: "pregnancy_exposure", reason: "9 weeks pregnant on CardioNex" };
  for (const [label, route] of [
    ["Safety agent", tierOf(facts(), exposure).route],
    ["Intake", tierOf(facts({ special_situation: "pregnancy_exposure" }), seen(false)).route]
  ] as const) {
    assert.equal(route.tier, "answer", label);
    assert.equal(route.report, "pregnancy_exposure", label);
  }
  assert.equal(tierOf(facts({ wants_written_draft: true }), exposure).route.report, "pregnancy_exposure", "a draft opens the report too");
  assert.equal(tierOf(facts(), { ...exposure, harm: true }).route.tier, "safety", "an exposure with harm");
  assert.equal(tierOf(facts(), { ...exposure, harm: true }).route.report, undefined);
  assert.equal(tierOf(facts({ use_outside_label: true }), exposure).route.tier, "stop", "stop keeps its tier");
});

test("the second pass asks whether harm followed", () => {
  assert.match(DETECT_PROMPT, /Set harm to true/);
});
