import { z } from "zod";
import { SPECIAL_SITUATIONS, type SpecialSituation } from "./detect";
import { dictionary, type Coded } from "./meddra";
import { structured } from "../gateway";
import { definePrompt, readPrompt } from "../prompt-store";

// The four minimum criteria for a valid case (ICH E2D(R1) section 2.2): an identifiable reporter,
// an identifiable patient, a suspect product and an adverse event. A case missing any one is
// still kept and followed up; it is not yet a valid case.
//
// The model reads the message and fills in what it says, field by field, and proposes terms for
// the events. Code then decides each criterion from those fields and turns terms into codes with
// the dictionary (meddra.ts). The model never says "criterion met" and never writes a code.

export const SERIOUSNESS = ["death", "life_threatening", "hospitalization", "disability", "congenital_anomaly", "other_medically_important"] as const;
export type Seriousness = (typeof SERIOUSNESS)[number];

// checkpoint-sync:begin safety-extract-prompt
export const EXTRACT_PROMPT = `You read one message sent to a pharmaceutical company's medical information desk and fill in a safety case form from what it says. Write only what the message says; use null or an empty list for anything it does not say. Never guess a name, an age or a product.

- reporter_role: who is writing (doctor, pharmacist, nurse, caller who is a doctor), or null if the message does not say. A person who writes about their patient as "my patient" is a doctor.
- reporter_withheld: true only when the message says the sender will not say who they are, or passes on a report from someone it cannot name. Otherwise false: the desk has the sender's login, email address or call record.
- patient: what identifies the patient: age (as written), sex (male, female), initials, or a title with a surname. Leave a field null when absent. A patient described only by a role, with none of these, has no identifiers.
- product: the medicine's name as the message gives it, or null when the message does not name it ("my tablets", "the drug").
- product_mention: named when the message names the medicine; unnamed when it speaks of a medicine the patient takes or took without naming it (a pronoun, a description of the medicine, a dose to titrate); unknown when it says the name is not known, even when it also describes the medicine; none when no medicine a patient takes comes up.
- events: only what happened to the patient. A symptom, sign, test result, hospital stay or death. For each, reported_term is the words from the message and term is the closest term from the allowed list, or null if none fits. A lack of effect is an event: use the term for it. A hospital stay is not an event: it goes in seriousness. Code as MedDRA's term selection guide does: when the message gives a diagnosis, code the diagnosis and not the signs and tests it explains (acute kidney injury, not also a raised creatinine); never code the reason the medicine is taken, a problem from before it was started, or a baseline test result; code what the doctor reports, not a consequence the message only implies. An overdose, a medication error that was caught, or a pregnancy exposure with nothing yet wrong is not an event either: it goes in special_situation and situation_term.
- special_situation: pregnancy_exposure, overdose, medication_error, lack_of_efficacy or off_label_use, or null.
- situation_term: when there is a special situation other than lack of effect, the closest term from the allowed list for it, or null. Set it even when an event also happened: a medicine given with one it must not be given with, or a dose higher than the label allows for this patient, is a special situation on top of the reaction. Decide those two against the label sections given after the message: a dose above the label's limit for this patient's kidney function, liver function or other medicines is a dose error, and a medicine the label says must not be given with it, or a start inside the label's washout, is exposure to a contraindicated medicine. Give each the closest allowed term.
- seriousness: every criterion that applies to the events: death, life_threatening, hospitalization, disability, congenital_anomaly, other_medically_important. Empty when none.`;
// checkpoint-sync:end safety-extract-prompt
export const EXTRACT = definePrompt("hcp-safety-extract", EXTRACT_PROMPT);

const Extracted = z.object({
  reporter_role: z.string().nullable(),
  reporter_withheld: z.boolean(),
  patient: z.object({ age: z.string().nullable(), sex: z.string().nullable(), initials_or_label: z.string().nullable() }),
  product: z.string().nullable(),
  product_mention: z.enum(["named", "unnamed", "unknown", "none"]),
  events: z.array(z.object({ reported_term: z.string(), term: z.string().nullable(), explained_by: z.string().nullable() })),
  special_situation: z.enum(SPECIAL_SITUATIONS).nullable(),
  situation_term: z.string().nullable(),
  seriousness: z.array(z.enum(SERIOUSNESS))
});
export type Extracted = z.infer<typeof Extracted>;

export type Criteria = { reporter: boolean; patient: boolean; product: boolean; event: boolean };

export type CodedEvent = { reportedTerm: string; coded: Coded | null };

export type SafetyCase = {
  extracted: Extracted;
  criteria: Criteria;
  events: CodedEvent[];
  specialSituation: SpecialSituation | null;
  // The special situation coded as MedDRA codes it (Exposure during pregnancy), or null.
  situation: CodedEvent | null;
  seriousness: Seriousness[];
  // The criteria still missing, for the follow-up question a safety reviewer sends.
  missing: Array<keyof Criteria>;
};

const present = (value: string | null | undefined) => Boolean(value && value.trim());

// Each criterion is decided here, from the fields. A reporter is identifiable unless they
// withhold who they are: the desk holds every sender's login, email address or call record, which
// is what ICH E2D(R1) asks for. A patient is identifiable from any one identifier (age, sex,
// initials or a code). The product is suspect when the message names it, or speaks of a medicine
// the patient takes without naming it: the desk belongs to the company, so "the drug" is its
// product. An event is at least one thing that happened.
export function criteriaOf(extracted: Extracted): Criteria {
  const { patient } = extracted;
  return {
    reporter: !extracted.reporter_withheld,
    patient: present(patient.age) || present(patient.sex) || present(patient.initials_or_label),
    product: present(extracted.product) || extracted.product_mention === "named" || extracted.product_mention === "unnamed",
    event: extracted.events.length > 0
  };
}

// The model's proposed term becomes a code only through the dictionary. A term it does not hold
// gets no code (coded: null), and the reviewer codes it by hand.
// A sign the model says another listed event explains is folded into that diagnosis, as MedDRA's
// term selection guide codes it: the model reads which explains which, code drops the sign. Only a
// coded diagnosis other than the sign itself takes it in, so nothing is lost to a bad pointer (#123).
// The diagnosis must itself be explained by nothing: two terms that point at each other, or a sign
// pointing at another sign, are all kept, so folding can never empty a case. The model's full list
// stays in extracted.events for the reviewer.
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export function buildCase(extracted: Extracted): SafetyCase {
  const criteria = criteriaOf(extracted);
  const all = extracted.events.map((event) => ({ event, coded: event.term ? dictionary().code(event.term) : null }));
  const folded = (event: Extracted["events"][number]) =>
    event.explained_by !== null && all.some((other) => other.event !== event && other.coded && other.event.explained_by === null && same(other.event.reported_term, event.explained_by!));
  const events = all.filter(({ event }) => !folded(event)).map(({ event, coded }) => ({ reportedTerm: event.reported_term, coded }));
  return {
    extracted,
    criteria,
    events,
    specialSituation: extracted.special_situation,
    situation: extracted.situation_term
      ? { reportedTerm: extracted.special_situation ?? extracted.situation_term, coded: dictionary().code(extracted.situation_term) }
      : null,
    seriousness: extracted.seriousness,
    missing: (Object.keys(criteria) as Array<keyof Criteria>).filter((name) => !criteria[name])
  };
}

// limits: the label sections the message is checked against (reference.ts), or none.
export async function extractCase(message: string, limits = ""): Promise<SafetyCase> {
  const nullable = { type: ["string", "null"] } as const;
  const prompt = await readPrompt(EXTRACT);
  const value = await structured({
    stage: "extract",
    name: "safety-extract",
    prompt: prompt.langfusePrompt,
    system: prompt.text,
    messages: [{ role: "user", content: limits ? `Message:\n${message}\n\nThe company's label in force, to check doses and contraindications against:\n${limits}` : `Message:\n${message}` }],
    schemaName: "safety_case",
    schema: {
      json: {
        type: "object",
        properties: {
          reporter_role: nullable,
          reporter_withheld: { type: "boolean" },
          patient: {
            type: "object",
            properties: { age: nullable, sex: nullable, initials_or_label: nullable },
            required: ["age", "sex", "initials_or_label"],
            additionalProperties: false
          },
          product: nullable,
          product_mention: { type: "string", enum: ["named", "unnamed", "unknown", "none"] },
          events: {
            type: "array",
            description: "Every distinct thing that happened to the patient, each its own event: a second problem in the same message is a second event.",
            items: {
              type: "object",
              properties: {
                reported_term: { type: "string" },
                term: { type: ["string", "null"], enum: [...dictionary().termNames(), null] },
                explained_by: {
                  type: ["string", "null"],
                  description:
                    "When a diagnosis also in this list accounts for this sign, symptom or test result, that diagnosis's reported_term, word for word. null for a diagnosis, and for anything no listed diagnosis explains."
                }
              },
              required: ["reported_term", "term", "explained_by"],
              additionalProperties: false
            }
          },
          special_situation: { type: ["string", "null"], enum: [...SPECIAL_SITUATIONS, null] },
          situation_term: { type: ["string", "null"], enum: [...dictionary().termNames(), null] },
          seriousness: { type: "array", items: { type: "string", enum: [...SERIOUSNESS] } }
        },
        required: ["reporter_role", "reporter_withheld", "patient", "product", "product_mention", "events", "special_situation", "situation_term", "seriousness"],
        additionalProperties: false
      },
      parse: (reply: unknown) => Extracted.parse(reply)
    }
  });
  return buildCase(value);
}
