import assert from "node:assert/strict";
import { test } from "node:test";
import { answerSchema, EVIDENCE_GAPS, intakeFactsSchema, VERDICT_REASONS, verdictSchema, WRITING_FAULTS } from "./agents";
import { DETECT_PROMPT, HARM, NO_HARM } from "./safety/detect";
import { TENANTS } from "./users";

// The handoffs between the desk's agents (docs/adr/0001-desk-agents.md). No model call: each
// contract is checked by what it accepts and what it refuses.

const facts = { harm_reported: false, special_situation: null, wants_written_draft: false, asks_for: "how_to_give", use_outside_label: false, approved_use: null, asks_for_advice: false, country: null };

test("Intake may name only the signed-in tenant's own medicines, other or none", () => {
  for (const tenant of Object.values(TENANTS)) {
    const schema = intakeFactsSchema(tenant.medicines);
    for (const medicine of [...tenant.medicines, "other", "none"]) assert.ok(schema.safeParse({ ...facts, medicine }).success, medicine);
    const foreign = Object.values(TENANTS).flatMap((each) => each.medicines).filter((name) => !tenant.medicines.includes(name));
    for (const medicine of foreign) assert.equal(schema.safeParse({ ...facts, medicine }).success, false, `${tenant.name} must not accept ${medicine}`);
  }
  assert.throws(() => intakeFactsSchema([]), /no medicines/);
});

test("every verdict reason is either an evidence gap or a writing fault, never both", () => {
  const gaps = new Set<string>(EVIDENCE_GAPS);
  assert.equal(WRITING_FAULTS.filter((reason) => gaps.has(reason)).length, 0);
  assert.equal(VERDICT_REASONS.length, EVIDENCE_GAPS.length + WRITING_FAULTS.length);
  assert.equal(verdictSchema.safeParse([{ sentence: 0, ok: false, reason: "made_up" }]).success, false);
  assert.ok(verdictSchema.safeParse([{ sentence: 0, ok: true, reason: null }]).success);
});

test("an empty quote is a well-formed Answer, so the Verifier, not the parser, refuses it", () => {
  const sentence = { text: "Take 10 mg once daily.", kind: "fact", evidence: [{ doc_id: "a", section: "2.1", quote: "" }] };
  assert.equal(answerSchema.safeParse({ outcome: "answered", sentences: [sentence] }).success, true);
  assert.equal(answerSchema.safeParse({ outcome: "guessed", sentences: [] }).success, false);
});

test("Intake's harm_reported and the Safety agent's harm are asked the same question", () => {
  const harm = intakeFactsSchema(["CardioNex"]).shape.harm_reported.description ?? "";
  assert.ok(harm.includes(HARM) && harm.includes(NO_HARM));
  assert.ok(DETECT_PROMPT.includes(HARM) && DETECT_PROMPT.includes(NO_HARM));
});
