import PostalMime from "postal-mime";
import { getActiveTraceId, observe, propagateAttributes, updateActiveObservation } from "@langfuse/tracing";
import { aiText, type AiMessage, type ChatMessage } from "../../shared/messages";
import { ANSWERS, type SentAnswer } from "../content/records";
import type { FactChecker } from "../content/fact-check";
import type { OutreachPlanner } from "../content/outreach";
import { REVIEW_STAMP, type ReviewInbox } from "../graph";
import { LABEL_SECTIONS, replacedBy, statusOn } from "../labels";
import type { MedinfoAgent } from "../medinfo-agent";
import { scrubPhi } from "../phi";
import { eventWorker, type Identity } from "../users";
import { cite, dayOf, type EventResult, type HcpEvent } from "./events";

// Lesson 16. One handler per event type. Each starts the same graph a person would (the desk,
// the fact-checker, the outreach planner), as the company's event worker, so an event stops at
// the review and safety tiers exactly as a chat does. Nothing here decides an item.
//
// A queue delivers at least once, so a handler may run twice for one event. Every effect is
// keyed by the event: the thread an event opens is named after it, and a second run reads that
// thread instead of asking again. The inbox items are keyed by their content (lesson 14).

export type EventDesk = {
  agent: MedinfoAgent;
  factChecker: FactChecker;
  outreachPlanner: OutreachPlanner;
  // The inbox and the thread owner list. Left out by scripts, whose threads are thrown away.
  inbox?: ReviewInbox & { ensureThread(threadId: string, owner: Identity): Promise<void> };
};

const insufficient = (report: string): EventResult => ({ outcome: "INSUFFICIENT_CONTEXT", report: `INSUFFICIENT_CONTEXT: ${report}`, itemIds: [] });

const lastAnswer = (messages: ChatMessage[]) => {
  const answers = messages.filter((message): message is AiMessage => message.type === "ai" && aiText(message) !== "");
  return answers.length ? aiText(answers[answers.length - 1]) : "";
};

// Asks the desk one question on a thread named after the event. A thread that already holds an
// answer is read, not asked again, so a second delivery never makes a second draft or report.
export async function askOnce(desk: EventDesk, threadId: string, user: Identity, question: string, today: string) {
  const done = lastAnswer((await desk.agent.readThread(threadId)).messages);
  if (done) return done;
  await desk.inbox?.ensureThread(threadId, user);
  const result = await desk.agent.runTurn({ threadId, user, inbox: desk.inbox, today, messages: [{ id: `${threadId}-question`, type: "human", content: question }] }, () => {});
  return lastAnswer(result.messages);
}

const threadFor = (event: HcpEvent, ...parts: string[]) => ["event", event.tenant_id, event.event_id, ...parts].join("-");

// Lesson 17. The open answers of a company that cite a label no longer in force on that day,
// each with the label that replaced it. The event handler and the nightly sweep both use this.
export function staleAnswers(tenantId: string, today: string): Array<{ answer: SentAnswer; inForce: string }> {
  return ANSWERS.filter((answer) => answer.tenantId === tenantId && answer.status === "open").flatMap((answer) => {
    const inForce = replacedBy(answer.docId, today);
    return inForce ? [{ answer, inForce }] : [];
  });
}

// One corrected draft for one answer, on a thread named after the answer and the label now in
// force. The event and the sweep share that name, so whichever comes second reads the draft the
// first one made instead of drafting it again.
// It runs as whoever started it: the event worker, or the sweep (lesson 17), so its cost is theirs.
// The desk is asked for a draft reply to the doctor's own question, so it goes to a reviewer, and
// answers it from the label in force that day. What the draft replaces is a fact code holds, so code
// states it. Asked to correct an answer it cannot see, the desk wrote "the earlier reply gave 5 mg"
// and cited the new label, which the Verifier rightly refused, and the doctor got no draft (#153).
export async function redraftAnswer(desk: EventDesk, answer: SentAnswer, today: string, inForce: string, user = eventWorker(answer.tenantId, answer.country)) {
  const threadId = ["redraft", answer.tenantId, answer.answerId, inForce].join("-");
  const draft = await askOnce(desk, threadId, user, `Draft a reply to ${answer.hcpId}. Their question: "${answer.question}"`, today);
  const replaces = `Replaces the answer of ${answer.askedAt}, which cited ${answer.docId} ${answer.section}. ${inForce} is in force from ${today}.`;
  // A redraft waits for a reviewer, so the desk stamps it. A reply without the stamp is the desk
  // withholding or refusing: no draft exists, and a person must answer the doctor.
  return { line: `${answer.answerId} for ${answer.hcpId} [answers, ${answer.answerId}]: ${replaces}\n\n${draft}`, drafted: draft.trimStart().startsWith(REVIEW_STAMP) };
}

export const LABEL_NO_DRAFT = "LABEL_NO_DRAFT";

// How many stale answers got a draft, and how many a person must now answer. The label event and
// the sweep both state it with these words.
export function redraftCount(stale: number, drafted: number) {
  const notDrafted = stale - drafted;
  return `${drafted} redrafted for review${
    notDrafted ? `, ${notDrafted} the desk could not redraft from the label in force, so a person must answer ${notDrafted === 1 ? "it" : "them"}` : ""
  }`;
}

// A new label version is in force: every open answer that cites the version it replaced gets a
// corrected draft, which waits for a medical reviewer before anything reaches the doctor.
async function labelInForce(desk: EventDesk, event: Extract<HcpEvent, { type: "label.in_force" }>): Promise<EventResult> {
  const today = dayOf(event);
  const doc = LABEL_SECTIONS.find((section) => section.docId === event.doc_id && section.tenantId === event.tenant_id);
  if (!doc || statusOn(doc, today) !== "active") return insufficient(`${event.doc_id} is not a label of your company in force on ${today}.`);
  const replaced = event.replaces;
  if (!replaced || replacedBy(replaced, today) !== event.doc_id) {
    return { outcome: "HANDLED", report: `LABEL_IN_FORCE: ${event.doc_id} is in force from ${today}. It replaces no earlier label, so no answer needs a correction ${cite(event.event_id)}.`, itemIds: [] };
  }
  const stale = ANSWERS.filter((answer) => answer.tenantId === event.tenant_id && answer.status === "open" && answer.docId === replaced);
  const redrafts: Awaited<ReturnType<typeof redraftAnswer>>[] = [];
  for (const answer of stale) redrafts.push(await redraftAnswer(desk, answer, today, event.doc_id));
  const drafted = redrafts.filter((redraft) => redraft.drafted).length;
  // The opening code says whether the run left anything to review.
  const code = stale.length && !drafted ? LABEL_NO_DRAFT : "LABEL_IN_FORCE";
  const header = `${code}: ${event.doc_id} replaced ${replaced} on ${today} ${cite(event.event_id)}. ${stale.length} open ${stale.length === 1 ? "answer cites" : "answers cite"} the old label${
    stale.length ? `: ${redraftCount(stale.length, drafted)}` : ""
  }.`;
  return { outcome: "HANDLED", report: [header, ...redrafts.map((redraft) => redraft.line)].join("\n\n"), itemIds: [] };
}

// An email reached the inbox. Its text goes to the desk as the doctor's words, so an adverse
// event takes the safety tier: identifiers removed, a report to the safety team, no advice.
// The body text the desk reads from an email; the eval's behavior judge reads the same text.
export async function emailText(rawEmail: string) {
  const email = await PostalMime.parse(rawEmail);
  return { subject: email.subject, text: (email.text ?? "").trim() };
}

async function emailReceived(desk: EventDesk, event: Extract<HcpEvent, { type: "email.received" }>): Promise<EventResult> {
  const email = await emailText(event.raw_email);
  const text = email.text;
  if (!text) return insufficient("the email has no text to read.");
  const reply = await askOnce(desk, threadFor(event), eventWorker(event.tenant_id, event.country), text, dayOf(event));
  // The subject is scrubbed too: a sender may put the record number there.
  const subject = scrubPhi(email.subject ?? "(no subject)").text;
  return { outcome: "HANDLED", report: `EMAIL_RECEIVED: "${subject}" ${cite(event.event_id)}\n\n${reply}`, itemIds: [] };
}

// A draft email was uploaded: the fact-checker reads it, and a flagged one waits for a reviewer.
async function draftUploaded(desk: EventDesk, event: Extract<HcpEvent, { type: "draft.uploaded" }>): Promise<EventResult> {
  const user = eventWorker(event.tenant_id, event.country, ["sales-rep"]);
  const threadId = threadFor(event);
  if (desk.inbox) await desk.inbox.ensureThread(threadId, user);
  const result = await desk.factChecker({ request: { draftId: event.draft_id }, user, inbox: desk.inbox, threadId: desk.inbox ? threadId : undefined });
  if (!result.draft) return insufficient(`${event.draft_id} is not a draft of your company.`);
  return { outcome: "HANDLED", report: `DRAFT_UPLOADED: ${event.draft_id} ${cite(event.event_id)}\n\n${result.report}`, itemIds: result.itemId ? [result.itemId] : [] };
}

// The call center logged a call: the planner plans that doctor's next email again with the call
// included, so an opt-out holds the email before anyone sends it. The hold is the planner's rule,
// not the model's choice.
async function callLogged(desk: EventDesk, event: Extract<HcpEvent, { type: "call.logged" }>): Promise<EventResult> {
  const user = eventWorker(event.tenant_id, event.country, ["sales-rep"]);
  const threadId = threadFor(event);
  if (desk.inbox) await desk.inbox.ensureThread(threadId, user);
  const plan = await desk.outreachPlanner({ query: `Plan the next email to ${event.hcp_id}; the call center just logged ${event.call_id}.`, user, inbox: desk.inbox, threadId: desk.inbox ? threadId : undefined });
  return { outcome: "HANDLED", report: `CALL_LOGGED: ${event.call_id} for ${event.hcp_id} ${cite(event.event_id)}\n\n${plan.report}`, itemIds: plan.itemId ? [plan.itemId] : [] };
}

export function createEventHandler(desk: EventDesk) {
  return observe(
    // sender is the company whose signing key the delivery carried (webhook.ts).
    async (event: HcpEvent, sender: string): Promise<EventResult> => {
      updateActiveObservation({ input: { eventId: event.event_id, type: event.type, tenantId: event.tenant_id } });
      return propagateAttributes(
        {
          sessionId: `event-${sender}-${event.event_id}`,
          userId: `events-${sender}`,
          metadata: { tenantId: sender, eventType: event.type },
          traceName: "hcp-event",
          tags: ["langfuse-workshop", "hcp-event", event.type]
        },
        async () => {
          // The sender's key decides the company. An event about another company is refused
          // before anything reads it, and says nothing about that company.
          const result =
            event.tenant_id !== sender
              ? insufficient(`event ${event.event_id} is not about your company, so it was not read.`)
              : event.type === "label.in_force"
                ? await labelInForce(desk, event)
                : event.type === "email.received"
                  ? await emailReceived(desk, event)
                  : event.type === "draft.uploaded"
                    ? await draftUploaded(desk, event)
                    : await callLogged(desk, event);
          updateActiveObservation({ output: result.report });
          return { ...result, traceId: getActiveTraceId() };
        }
      );
    },
    { name: "hcp-event", asType: "agent", captureInput: false }
  );
}

export type EventHandler = ReturnType<typeof createEventHandler>;
