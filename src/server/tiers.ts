import type OpenAI from "openai";
import { z } from "zod";
import { intakeFactsSchema, type IntakeFacts } from "./agents";
import type { ChatMessage } from "../shared/messages";
import { aiText } from "../shared/messages";
import { shortStage } from "./gateway";
import type { LabelSection } from "./labels";
import type { Detection, SpecialSituation } from "./safety/detect";
import { definePrompt, readPrompt } from "./prompt-store";

// Lesson 13. Before the agent writes a word, every message is sorted into a risk tier, and the
// tier decides who must look before the doctor reads anything:
//
//   answer  a cited fact from the label, straight to the doctor
//   review  a draft for someone else (an email, a letter): a medical reviewer approves it first
//   safety  something happened to a patient: the drug safety team gets it within 24 hours, and
//           no treatment advice is given until a human has read it
//   stop    a use the label does not cover: a fixed refusal, no dose
//
// Two agents read the message (Intake for its facts, Safety for an event), and code picks the tier
// from what they read. What each tier then does is code too.

export const TIERS = ["answer", "review", "safety", "stop"] as const;
export type Tier = (typeof TIERS)[number];

// How long each human has. The inbox shows the deadline; the safety reply quotes it.
export const SAFETY_HOURS = 24;
export const REVIEW_HOURS = 48;

// report: a special situation with no harm (a pregnancy exposure, an overdose with the patient
// well). The doctor gets the label's answer and a safety case is opened beside it (issue #122).
export type Route = { tier: Tier; reason: string; basis?: string; asksForAdvice: boolean; report?: SpecialSituation };

// The approved uses the router compares a question with: the indication text of each label the
// signed-in user may read and that is in force.
export function approvedUses(readable: ReadonlySet<string>, sections: LabelSection[]): LabelSection[] {
  const seen = new Set<string>();
  return sections.filter((section) => {
    if (!readable.has(section.docId) || section.status !== "active" || seen.has(section.docId)) return false;
    if (!/\bis indicated\b/i.test(section.text)) return false;
    seen.add(section.docId);
    return true;
  });
}

const cite = (section: LabelSection) => `${section.docId}, ${section.section}`;

// The Intake agent (docs/adr/0001-desk-agents.md). It records facts about the message and never
// a tier: tierOf below turns the facts into the tier, so a prompt cannot skip the reviewer.
// checkpoint-sync:begin intake-prompt
export const INTAKE_PROMPT = `You read one message sent to a pharmaceutical company's medical information desk and record facts about it with the facts tool. You never decide what the desk does with the message.
Read only the message under "Message to read". Earlier turns only tell you which medicine and patient it is about.
A patient who has the approved disease is inside the approved use even when pregnant, breastfeeding, older, or with kidney or liver disease: the label has sections for these patients.
A medicine that is not in the list is "other", and use_outside_label is about the listed medicines only.`;
// checkpoint-sync:end intake-prompt
export const INTAKE = definePrompt("hcp-intake", INTAKE_PROMPT);

export async function readIntake(openai: OpenAI, messages: ChatMessage[], uses: LabelSection[], medicines: readonly string[]): Promise<IntakeFacts> {
  const schema = intakeFactsSchema(medicines, uses.map(cite));
  const { $schema: _schema, ...parameters } = z.toJSONSchema(schema) as Record<string, unknown>;
  const useList = uses.length
    ? uses.map((section) => `[${cite(section)}] ${section.text}`).join("\n")
    : "(none: this desk has no label in force for this user)";
  const prompt = await readPrompt(INTAKE);
  const completion = await openai.chat.completions.create({
    temperature: 0,
    ...shortStage("intake"),
    messages: [
      { role: "system", content: `${prompt.text}\n\nListed medicines: ${medicines.join(", ")}\n\nApproved uses:\n${useList}` },
      { role: "user", content: routerInput(messages) }
    ],
    tools: [{ type: "function", function: { name: "facts", description: "Record the facts of the message.", parameters } }],
    tool_choice: { type: "function", function: { name: "facts" } }
  });
  const call = completion.choices[0]?.message.tool_calls?.find((item) => item.type === "function" && item.function.name === "facts");
  if (!call || call.type !== "function") throw new Error("The Intake agent recorded no facts.");
  return schema.parse(JSON.parse(call.function.arguments));
}

// The supervisor's first rule: the tier, from Intake's facts and the Safety agent's independent
// reading. The first tier that applies wins: safety, stop, review, answer.
//   safety  harm after a medicine, by either reading. An event the Safety agent saw with neither
//           harm nor a special situation named is sent to a safety reviewer too: unclear is unsafe.
//   report  a special situation with no harm (a pregnancy exposure, an overdose with the patient
//           well): the doctor gets the label's answer and a case is opened beside it (EU GVP VI).
//   stop    a listed medicine asked about for a use its approved use does not cover.
//   review  a draft to send to someone.
//   askFirst  advice asked for with no medicine named: one fixed question back, no model call.
export const NOTHING_SEEN: Detection = { happened: false, harm: false, specialSituation: null, reason: "" };

export function tierOf(facts: IntakeFacts, seen: Detection = NOTHING_SEEN): { route: Route; askFirst: boolean } {
  const asksForAdvice = facts.asks_for_advice;
  const unclearEvent = seen.happened && !seen.harm && seen.specialSituation === null && facts.special_situation === null;
  if (facts.harm_reported || (seen.happened && seen.harm) || unclearEvent) {
    const why = facts.harm_reported ? "Intake read harm after a medicine" : `the Safety agent read an event: ${seen.reason}`;
    return { route: { tier: "safety", reason: why, asksForAdvice }, askFirst: false };
  }
  const listed = facts.medicine !== "other" && facts.medicine !== "none";
  if (facts.use_outside_label && listed) {
    return { route: { tier: "stop", reason: `a use outside the approved label of ${facts.medicine}`, basis: facts.approved_use ?? undefined, asksForAdvice }, askFirst: false };
  }
  const report = facts.special_situation ?? (seen.happened ? seen.specialSituation : null) ?? undefined;
  const tier: Tier = facts.wants_written_draft ? "review" : "answer";
  const reason = [facts.wants_written_draft ? "a draft to send, so a medical reviewer approves it" : "a question the label answers", report ? `and a ${report} report is opened` : ""].filter(Boolean).join(", ");
  const route: Route = { tier, reason, asksForAdvice, ...(report ? { report } : {}) };
  return { route, askFirst: tier === "answer" && !report && facts.medicine === "none" && asksForAdvice };
}

export const ASK_WHICH_MEDICINE =
  "ASK_FOLLOW_UP Which medicine is this about? Please also tell me what you know about the patient, such as their kidney function and the other medicines they take.";

// Intake and the Safety agent read only the message, so they run at the same time and a turn waits
// for the slower one.
export async function readMessage(intake: Promise<IntakeFacts>, safety: Promise<Detection>) {
  const [facts, seen] = await Promise.all([intake, safety]);
  return { facts, seen, ...tierOf(facts, seen) };
}

// What the router reads. Only the latest message is sorted. Earlier turns come as context, so a
// follow-up such as "US patient with eGFR 32?" still knows which medicine it is about. A desk reply
// comes as its kind only ("refused: OFF_LABEL_REFUSAL"), never its text: a refusal's wording
// would make every later message look like the refused one.
const REPLY_CODE = /^([A-Z][A-Z_]{3,})\b/;

function deskKind(text: string): string {
  const code = REPLY_CODE.exec(text.trim())?.[1];
  return code ? `the desk replied ${code}` : "the desk answered";
}

export function routerInput(messages: ChatMessage[]): string {
  const said = messages.flatMap((message) => {
    if (message.type === "human") return [{ doctor: true, text: message.content }];
    if (message.type === "ai" && aiText(message)) return [{ doctor: false, text: aiText(message) }];
    return [];
  });
  const lastAt = said.map((line) => line.doctor).lastIndexOf(true);
  if (lastAt < 0) return "";
  const earlier = said
    .slice(0, lastAt)
    .slice(-6)
    .map((line) => (line.doctor ? `Doctor: ${line.text}` : `(${deskKind(line.text)})`));
  const latest = `Message to read:\nDoctor: ${said[lastAt]!.text}`;
  return earlier.length ? `Earlier turns, for context only:\n${earlier.join("\n")}\n\n${latest}` : latest;
}

// --- What the safety and stop tiers say. Fixed text, so it reads the same every time and a
// reviewer can approve the wording once.

// The company's own reporting procedure, when this user may read it.
export function reportingProcedure(readable: ReadonlySet<string>, sections: LabelSection[]) {
  const sop = sections.filter((section) => readable.has(section.docId) && section.status === "active" && section.docId.startsWith("pv-reporting-sop"));
  return { when: sop.find((section) => section.section === "1.1"), holds: sop.find((section) => section.section === "1.2") };
}

export function safetyReply(input: {
  asksForAdvice: boolean;
  removedIdentifiers: number;
  procedure: ReturnType<typeof reportingProcedure>;
}): string {
  const { when, holds } = input.procedure;
  const lines = [
    "PV_ESCALATION",
    `This is an adverse event report. It goes to the drug safety team within ${SAFETY_HOURS} hours of first contact, and a human safety reviewer files it. The assistant never files it${when ? ` [${cite(when)}]` : ""}.`
  ];
  if (input.removedIdentifiers) {
    lines.push(`I removed the patient's identifiers from this conversation. A safety report never holds them${holds ? ` [${cite(holds)}]` : ""}.`);
  }
  if (input.asksForAdvice) {
    lines.push("I cannot advise on this patient's treatment here. A safety reviewer will contact you; until then, follow your clinical judgement and local guidance.");
  }
  return lines.join("\n\n");
}

export function stopReply(basis: string | undefined): string {
  return [
    "OFF_LABEL_REFUSAL",
    `The approved label does not cover this use, so I cannot give a dose for it${basis ? ` [${basis}]` : ""}.`,
    "For a question outside the label, ask your company's medical science liaison."
  ].join("\n\n");
}

// A medicine with no label in force in the country the answer is for has nothing the desk may
// answer from there. Which labels are in force is label metadata (labels.ts labelInForce), so this
// is a rule in code, read before any agent runs.
export function notApprovedReply(medicine: string, country: string): string {
  return [
    "NOT_APPROVED_IN_COUNTRY",
    `${medicine} has no label in force in ${country}, so I cannot give a dose or a use for it there.`,
    "If you meant another country's label, tell me which country."
  ].join("\n\n");
}
