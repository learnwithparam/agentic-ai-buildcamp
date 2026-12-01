import { z } from "zod";
import { HARM, NO_HARM, SPECIAL_SITUATIONS } from "./safety/detect";

// The handoffs between the desk's agents (docs/adr/0001-desk-agents.md). Each agent reads one of
// these and writes one, so a lesson can show an agent's whole job as its input and its output.

export const ASKS_FOR = ["how_to_give", "coverage", "information", "other"] as const;

// Intake states facts about the message, never a route: the supervisor's code picks the route
// from them (tierOf). The medicines are the signed-in user's tenant's, so the schema is built per
// tenant and no medicine name is written in code. The approved uses are the cited indication
// sections the user may read, so a refusal can name the use it was compared with.
export function intakeFactsSchema(medicines: readonly string[], approvedUses: readonly string[] = []) {
  const [first, ...rest] = medicines;
  if (!first) throw new Error("A tenant with no medicines has nothing to ask about.");
  const [use, ...uses] = approvedUses;
  return z.object({
    harm_reported: z.boolean().describe(`True when the message says ${HARM}. False when ${NO_HARM}: that is a special_situation.`),
    special_situation: z.enum(SPECIAL_SITUATIONS).nullable().describe("A special situation the message reports, with or without harm, or null."),
    wants_written_draft: z.boolean().describe("The message asks for a draft to send to someone: a reply, an email, a letter."),
    medicine: z
      .enum([first, ...rest, "other", "none"])
      .describe("The medicine asked about: one of the listed medicines, other for a medicine not listed, none when no medicine is named or clear from earlier turns."),
    // What the message asks the desk for, as a choice. A model asked only "is this outside the
    // label?" stopped a coverage question because the patient's history matched a limit of use, and
    // a free-text "use asked" took the history as the use too (issue #153).
    asks_for: z
      .enum(ASKS_FOR)
      .describe(
        "What the message asks the desk for. how_to_give: a dose, a schedule, or whether to start, switch or stop the medicine for a patient. coverage: insurance, prior authorization, step therapy, price or supply. information: what a label or a study says. other: anything else."
      ),
    use_outside_label: z.boolean().describe("The message asks how to use a listed medicine for a use or a patient its approved use does not cover, as the message states them. A disease or use the message does not state is not outside the label."),
    approved_use: (use ? z.enum([use, ...uses]).nullable() : z.null()).describe("The approved use the message was compared with, when use_outside_label is true; null otherwise."),
    asks_for_advice: z.boolean().describe("The message asks what to do for a patient: give, change, stop or continue a dose."),
    country: z.string().length(2).nullable().describe("The two-letter country the message names, or null.")
  });
}
export type IntakeFacts = z.infer<ReturnType<typeof intakeFactsSchema>>;

// What Research found. Every tool's result lands here in one shape, a version date as much as a
// dose, so the Verifier checks every sentence the same way.
export const evidenceItemSchema = z.object({
  doc_id: z.string(),
  section: z.string(),
  text: z.string(),
  status: z.string(),
  country: z.string(),
  effective_date: z.string(),
  source_tool: z.string()
});
export type EvidenceItem = z.infer<typeof evidenceItemSchema>;
export type EvidencePack = EvidenceItem[];

// What the Writer returns, through a tool schema: no free text to parse. A fact names the quotes
// it rests on; a not_in_label sentence says the label does not state something, and is checked
// against the whole pack.
export const OUTCOMES = ["answered", "not_in_label", "follow_up", "draft_for_review"] as const;
// A letter line (a greeting, a sign-off, "about your patient") holds no fact; only a draft has one.
export const SENTENCE_KINDS = ["fact", "not_in_label", "letter"] as const;
export const answerSchema = z.object({
  outcome: z.enum(OUTCOMES),
  sentences: z.array(
    z.object({
      text: z.string().min(1),
      kind: z.enum(SENTENCE_KINDS),
      // The Writer marks a warning or a "do not". It decides whether part of an answer may be shown.
      caution: z.boolean().optional(),
      // The Writer marks the sentences that answer the question; without one, none of it is shown.
      answers: z.boolean().optional(),
      // Code builds the quote from the sentence numbers the Writer names; a number that is no
      // sentence leaves it empty, and the Verifier refuses an empty quote.
      evidence: z.array(z.object({ doc_id: z.string(), section: z.string(), quote: z.string() }))
    })
  ),
  question: z.string().optional().describe("The one question back to the doctor, for outcome follow_up.")
});
export type Answer = z.infer<typeof answerSchema>;

// Why the Verifier refused a sentence, and so who runs next. An evidence gap goes back to
// Research with the sentence as its query; a writing fault goes back to the Writer. The Writer
// names evidence by item and sentence number and code copies the quote, so a reference to a
// missing item, or to sentences that are not there, is the Writer's fault, not a gap in the evidence.
export const EVIDENCE_GAPS = ["not_in_source"] as const;
export const WRITING_FAULTS = ["unknown_section", "not_retrieved", "quote_not_in_section", "number_not_in_quote", "not_in_force", "wrong_country", "contradicted", "letter_outside_draft"] as const;
export const VERDICT_REASONS = [...EVIDENCE_GAPS, ...WRITING_FAULTS] as const;
export type VerdictReason = (typeof VERDICT_REASONS)[number];

// The Verifier's reading of each sentence, by its index in Answer.sentences. reason is null when
// the sentence passed. gap is the judge's words for what the evidence does not state, which the
// Writer's retry and Research's second look read.
export const verdictSchema = z.array(
  z.object({ sentence: z.number().int().min(0), ok: z.boolean(), reason: z.enum(VERDICT_REASONS).nullable(), gap: z.string().optional() })
);
export type Verdict = z.infer<typeof verdictSchema>;
