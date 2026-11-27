import type { ReviewStatus } from "./reviews";
import { randomUUID } from "node:crypto";
import { Annotation, Command, END, START, StateGraph, interrupt } from "@langchain/langgraph";
import type { BaseCheckpointSaver } from "@langchain/langgraph";
import type { LangGraphRunnableConfig } from "@langchain/langgraph";
import {
  aiText,
  type AiMessage,
  type ApprovalDecision,
  type ApprovalRequest,
  type ChatMessage,
  type HumanMessage,
  type StreamEvent,
  type ToolMessage
} from "../shared/messages";
import { answerRun, type AnswerRun } from "../shared/run";
import { PART_LEFT_OUT, WITHHELD_REPLY, type CitationProblem } from "./citations";
import { timed, TURN_BUDGET, withinBudget, type TurnBudget } from "./ops/meter";
import type { Identity } from "./users";
import type { Route } from "./tiers";
import type { Answer, EvidencePack, IntakeFacts, Verdict } from "./agents";
import type { SpecialSituation } from "./safety/detect";
import { afterVerdict, MAX_TRIES, shownPart, type AfterVerdict } from "./supervisor";
import { TODAY } from "./tools";
import { checkedSentences } from "./verifier";
import { renderAnswer, type WriterFeedback, type WriterResult } from "./writer";

// The agent graph (docs/adr/0001-desk-agents.md). The router sorts the question into a risk tier
// (lesson 13, see buildGraph). Research calls the model for lookups and the tools node runs them,
// until Research says it is done. The Writer answers from what Research found, the Verifier checks
// every sentence, and the supervisor's rule (src/server/supervisor.ts) picks who runs next. The
// doctor sees an answer only once it has passed. A draft waits for a medical reviewer.

function mergeById(current: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const merged = [...current];
  for (const message of incoming) {
    const at = merged.findIndex((existing) => existing.id === message.id);
    if (at === -1) merged.push(message);
    else merged[at] = message;
  }
  return merged;
}

export const State = Annotation.Root({
  messages: Annotation<ChatMessage[]>({ reducer: mergeById, default: () => [] }),
  // Lesson 13: the tier the router chose for the latest question, and when its reviewer is due.
  route: Annotation<Route | null>({ reducer: (_current, next) => next, default: () => null }),
  dueAt: Annotation<string | null>({ reducer: (_current, next) => next, default: () => null }),
  // Lesson 16: the day this turn answers for. A chat is today; an event can name its own day.
  today: Annotation<string>({ reducer: (_current, next) => next, default: () => TODAY }),
  // Step 2B: how each reply was made (src/shared/run.ts), keyed by the reply's message id, so the
  // chat shows it under that answer after a reload too.
  runs: Annotation<Record<string, AnswerRun>>({ reducer: (current, next) => ({ ...current, ...next }), default: () => ({}) }),
  // The Intake agent's facts about the latest question, which Research reads (docs/adr/0001-desk-agents.md).
  facts: Annotation<IntakeFacts | null>({ reducer: (_current, next) => next, default: () => null }),
  // What Research found for this question, and the facts it could not find.
  evidence: Annotation<EvidencePack>({ reducer: (_current, next) => next, default: () => [] }),
  missing: Annotation<string[]>({ reducer: (_current, next) => next, default: () => [] }),
  // Set by Research when it says it is done, so the supervisor reads a fact, not the last message.
  researched: Annotation<boolean>({ reducer: (_current, next) => next, default: () => false }),
  // The sentences the Verifier found no evidence for, which Research looks for on its next run.
  gaps: Annotation<string[]>({ reducer: (_current, next) => next, default: () => [] }),
  // The Writer's latest answer, or why it could not be used, and how many times it has written.
  answer: Annotation<Answer | null>({ reducer: (_current, next) => next, default: () => null }),
  writeProblem: Annotation<string | null>({ reducer: (_current, next) => next, default: () => null }),
  tries: Annotation<number>({ reducer: (_current, next) => next, default: () => 0 }),
  // The Verifier's reading of that answer, who runs next, and every sentence refused this turn.
  verdict: Annotation<Verdict | null>({ reducer: (_current, next) => next, default: () => null }),
  next: Annotation<AfterVerdict | null>({ reducer: (_current, next) => next, default: () => null }),
  refused: Annotation<CitationProblem[]>({ reducer: (_current, next) => next, default: () => [] })
});
export type GraphState = typeof State.State;
type NodeResult = Promise<Partial<GraphState>> | Partial<GraphState>;
type Node = (state: GraphState, config: LangGraphRunnableConfig) => NodeResult;

function lastHuman(state: GraphState): HumanMessage | undefined {
  return [...state.messages].reverse().find((message): message is HumanMessage => message.type === "human");
}

function last<T extends ChatMessage["type"]>(state: GraphState, type: T) {
  const message = state.messages.at(-1);
  return message?.type === type ? (message as Extract<ChatMessage, { type: T }>) : undefined;
}

// The Writer. It is given the last answer and its verdict when it writes again, so it fixes what
// was refused rather than guess. write is the model call (src/server/writer.ts writeAnswer).
export type WriteAnswer = (state: GraphState, feedback?: WriterFeedback) => Promise<WriterResult>;

export async function writerStep(write: WriteAnswer, state: GraphState): Promise<Partial<GraphState>> {
  const feedback: WriterFeedback | undefined =
    state.answer && state.verdict ? { previous: state.answer, verdict: state.verdict } : state.writeProblem ? { previous: null, problem: state.writeProblem } : undefined;
  const result = await timed("writer", () => write(state, feedback));
  return { answer: result.answer, writeProblem: result.problem, tries: state.tries + 1, verdict: null };
}

// Lesson 21. What the check decided, for the trace and the run panel: passed on the first answer,
// passed after the Writer wrote again, shown in part, or withheld.
export type CitationOutcome = { outcome: "passed" | "rewritten" | "partial" | "withheld"; problems: CitationProblem[] };

export function outcomeOf(state: GraphState): CitationOutcome {
  const outcome = state.next === "withheld" || state.next === "partial" ? state.next : state.tries > 1 ? "rewritten" : "passed";
  return { outcome, problems: state.refused };
}

// Each refused sentence as a problem the run panel and the trace show.
export function refusedSentences(answer: Answer, verdict: Verdict): CitationProblem[] {
  return verdict.flatMap((item) => {
    const sentence = checkedSentences(answer)[item.sentence];
    if (item.ok || !sentence) return [];
    const citation = sentence.evidence.map((ref) => `${ref.doc_id}, ${ref.section}`).join("; ") || "no evidence";
    return [{ kind: "claim" as const, reason: item.reason ?? "not_in_source", citation, claim: sentence.text }];
  });
}

// The Verifier, then the supervisor's rule. check is the Verifier (src/server/verifier.ts verify).
// An answer the Writer could not give counts as a refused one. Going back to Research clears its
// done flag and hands it the sentences that had no evidence.
export type CheckAnswer = (answer: Answer, pack: EvidencePack) => Promise<Verdict>;

export async function verifyStep(check: CheckAnswer, state: GraphState): Promise<Partial<GraphState>> {
  if (!state.answer) return { next: state.tries >= MAX_TRIES ? "withheld" : "writer" };
  const verdict = await timed("verifier", () => check(state.answer!, state.evidence));
  const path = state.route?.tier === "review" ? "review" : "answer";
  const next = afterVerdict(verdict, state.tries, path, state.answer);
  const refused = [...state.refused, ...refusedSentences(state.answer, verdict)];
  if (next !== "research") return { verdict, next, refused };
  const gaps = verdict
    .filter((item) => item.reason === "not_in_source")
    .map((item) => `${checkedSentences(state.answer!)[item.sentence]?.text ?? ""}${item.gap ? ` (not stated: ${item.gap})` : ""}`);
  return { verdict, next, refused, researched: false, gaps };
}

// The reply the doctor reads, under one id per question, sent to the chat only now.
function reply(state: GraphState, config: LangGraphRunnableConfig, text: string): Partial<GraphState> {
  const message: AiMessage = { id: `reply-${lastHuman(state)?.id ?? randomUUID()}`, type: "ai", content: [{ type: "text", text }], tool_calls: [] };
  config.writer?.(message);
  return { messages: [message] };
}

export function finalizeStep(state: GraphState, config: LangGraphRunnableConfig) {
  if (!state.answer) return reply(state, config, WITHHELD_REPLY);
  if (state.next !== "partial" || !state.verdict) return reply(state, config, renderAnswer(state.answer));
  return reply(state, config, `${renderAnswer(shownPart(state.answer, state.verdict))} ${PART_LEFT_OUT}`);
}
export const withholdStep = (state: GraphState, config: LangGraphRunnableConfig) => reply(state, config, WITHHELD_REPLY);

export function userOf(config: LangGraphRunnableConfig): Identity {
  const user = config.configurable?.user as Identity | undefined;
  if (!user) throw new Error("A graph run needs the signed-in user in its config.");
  return user;
}

export async function toolsStep(
  state: GraphState,
  runTool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>
): Promise<Partial<GraphState>> {
  const request = last(state, "ai");
  // The calls of one model message do not depend on each other, so they run at the same time.
  // Promise.all keeps the order of the calls, so the results sit in the thread as the model asked.
  const results: ToolMessage[] = await Promise.all(
    (request?.tool_calls ?? []).map(async (call): Promise<ToolMessage> => {
      const result = await timed(`tool:${call.name}`, () => runTool(call.name, call.args));
      return {
        id: `tool-${call.id}`,
        type: "tool",
        tool_call_id: call.id,
        name: call.name,
        content: JSON.stringify(result),
        status: result.ok === false ? "error" : "success"
      };
    })
  );
  return { messages: results };
}

// Lesson 13. What the review tier hands a human, and how the graph waits for them. The inbox is
// passed in the run config: the web app gives the Postgres one, and scripts (the dataset run)
// give none, so a throwaway thread writes no inbox row.
export type ReviewSubmission = {
  id: string;
  // Lesson 14 adds a flagged email (for a medical reviewer) and an outreach step (for a sales rep).
  kind: "draft" | "adverse_event" | "email" | "outreach";
  threadId: string;
  tenantId: string;
  traceId?: string;
  question: string;
  body: string;
  // Step 2B: how the answer was made, for the reviewer to read beside it.
  run?: AnswerRun;
};
export interface ReviewInbox {
  // Must be safe to call twice with the same id: a node runs again when its thread resumes.
  // It returns the item's status: one already decided stays decided.
  submit(item: ReviewSubmission): Promise<{ dueAt: Date; status: ReviewStatus }>;
}

export function inboxOf(config: LangGraphRunnableConfig): ReviewInbox | undefined {
  return config.configurable?.inbox as ReviewInbox | undefined;
}

function threadIdOf(config: LangGraphRunnableConfig): string {
  return String(config.configurable?.thread_id ?? "");
}

export const REVIEW_STAMP = "REVIEW_REQUIRED";

// The draft is stamped in code, so the doctor and the reviewer see the same marker whatever the
// model wrote, and it goes into the inbox before the graph waits.
export async function submitDraftStep(state: GraphState, config: LangGraphRunnableConfig, traceId?: string): Promise<Partial<GraphState>> {
  const answer = last(state, "ai");
  const question = lastHuman(state)?.content ?? "";
  if (!answer) return {};
  const text = aiText(answer);
  const stamped = text.startsWith(REVIEW_STAMP) ? text : `${REVIEW_STAMP}\n\n${text}`;
  const user = userOf(config);
  const submitted = await inboxOf(config)?.submit({
    id: `draft-${threadIdOf(config)}-${answer.id}`,
    kind: "draft",
    threadId: threadIdOf(config),
    tenantId: user.tenantId,
    traceId,
    question,
    body: stamped,
    run: state.runs[answer.id]
  });
  const message: AiMessage = { ...answer, content: [{ type: "text", text: stamped }] };
  return { messages: [message], dueAt: submitted?.dueAt.toISOString() ?? null };
}

export function reviewStep(state: GraphState, config: LangGraphRunnableConfig): Partial<GraphState> {
  const answer = last(state, "ai");
  if (!answer) return {};
  const itemId = `draft-${threadIdOf(config)}-${answer.id}`;
  const decision = interrupt<ApprovalRequest, ApprovalDecision>({
    kind: "approval",
    itemId,
    question: lastHuman(state)?.content ?? "",
    draft: aiText(answer),
    dueAt: state.dueAt ?? ""
  });
  // A decision made for another draft never releases this one.
  if (decision.itemId !== itemId) throw new Error(`The decision is for ${decision.itemId}, not for ${itemId}.`);
  const note: AiMessage = {
    id: `review-${answer.id}`,
    type: "ai",
    content: [
      {
        type: "text",
        text:
          decision.decision === "approve"
            ? "A medical reviewer approved this draft. It is ready to send."
            : "A medical reviewer rejected this draft. Nothing was sent."
      }
    ],
    tool_calls: []
  };
  return { messages: [note] };
}

// What the doctor gets when a turn reaches its budget before the answer is written. A part
// answer is never sent: the turn stops and says so (docs/adr/0001-desk-agents.md).
export const OVER_BUDGET_REPLY =
  "This question needed more lookups than one answer may use, so I am not sending a part answer. Please ask the medical information team.";

// The safety and stop tiers reply with fixed text and never call the agent.
export function fixedReply(state: GraphState, text: string): Partial<GraphState> {
  const question = lastHuman(state);
  return { messages: [{ id: `reply-${question?.id ?? randomUUID()}`, type: "ai", content: [{ type: "text", text }], tool_calls: [] }] };
}

// Issue #122. A special situation with no harm (a pregnancy exposure, an overdose with the patient
// well) is answered and reported. After the citation check, whatever it decided, the answer gets
// one sentence saying a report was opened, and the safety inbox gets the case. The case is opened
// even when the answer was withheld: the report never depends on the answer.
const SITUATION_WORDS: Record<SpecialSituation, string> = {
  pregnancy_exposure: "exposure in pregnancy",
  overdose: "overdose",
  medication_error: "medication error",
  lack_of_efficacy: "lack of effect",
  off_label_use: "use outside the label"
};

export const reportNotice = (situation: SpecialSituation) =>
  `I have also passed this to the safety team as a report of ${SITUATION_WORDS[situation]}: the company records every one, even when the patient is well. They may contact you for follow-up.`;

export async function reportStep(state: GraphState, config: LangGraphRunnableConfig, caseDraft: string, traceId?: string): Promise<Partial<GraphState>> {
  const situation = state.route?.report;
  const answer = last(state, "ai");
  if (!situation || !answer) return {};
  const notice = reportNotice(situation);
  await submitAdverseEvent(state, config, `${notice}\n\n${caseDraft}`, traceId);
  return { messages: [{ ...answer, content: [...answer.content, { type: "text", text: `\n\n${notice}` }] }] };
}

// The report holds the doctor's (scrubbed) words and the fixed reply the desk gave them.
export async function submitAdverseEvent(state: GraphState, config: LangGraphRunnableConfig, reply: string, traceId?: string) {
  const question = lastHuman(state);
  const user = userOf(config);
  return inboxOf(config)?.submit({
    id: `ae-${threadIdOf(config)}-${question?.id ?? randomUUID()}`,
    kind: "adverse_event",
    threadId: threadIdOf(config),
    tenantId: user.tenantId,
    traceId,
    question: question?.content ?? "",
    body: reply,
    run: answerRun([], state.route, null)
  });
}

type Nodes = { router: Node; research: Node; tools: Node; writer: Node; verify: Node; finalize: Node; withhold: Node; submit: Node; review: Node; report: Node; safety: Node; stop: Node };

// START -> router -> answer: research <-> tools, writer -> verify -> finalize -> END
//                    (a special situation with no harm: finalize -> report, to the safety inbox -> END, or -> submit on review)
//                 -> review: research <-> tools, writer -> verify -> finalize -> submit -> review (waits for a human) -> END
//          verify -> writer (a writing fault) or research (no evidence for a sentence), at most MAX_TRIES answers,
//                    then withhold -> END (or -> report)
//                 -> safety: fixed reply, report to the safety inbox -> END
//                 -> stop:   fixed refusal -> END
// The router may also answer itself (the lesson 10 out-of-scope door), and then the turn ends.
// Research runs until it says it is done. Before each run of Research or the Writer the
// supervisor reads the turn's meter: a turn past its budget of calls or dollars goes to "budget",
// which replies OVER_BUDGET_REPLY (and still opens a report).
export function buildGraph(nodes: Nodes, checkpointer: BaseCheckpointSaver, budget: TurnBudget = TURN_BUDGET) {
  const ifWithinBudget = (next: "research" | "writer") => async () => ((await withinBudget(budget)) ? next : "budget");
  return new StateGraph(State)
    .addNode("router", nodes.router)
    .addNode("research", nodes.research)
    .addNode("tools", nodes.tools)
    .addNode("writer", nodes.writer)
    .addNode("verify", nodes.verify)
    .addNode("finalize", nodes.finalize)
    .addNode("withhold", nodes.withhold)
    .addNode("submit", nodes.submit)
    .addNode("review", nodes.review)
    .addNode("report", nodes.report)
    .addNode("safety", nodes.safety)
    .addNode("stop", nodes.stop)
    .addNode("budget", (state: GraphState) => fixedReply(state, OVER_BUDGET_REPLY))
    .addEdge(START, "router")
    .addConditionalEdges(
      "router",
      (state) => {
        if (last(state, "ai")) return END;
        // No tier means the router failed: stop the turn rather than guess the safest-looking path.
        if (!state.route) throw new Error("The router chose no tier.");
        const { tier } = state.route;
        return tier === "safety" ? "safety" : tier === "stop" ? "stop" : ifWithinBudget("research")();
      },
      ["research", "budget", "safety", "stop", END]
    )
    // Research's lookups go to the tools. A step with none means it is done, and the Writer runs.
    .addConditionalEdges("research", (state) => (state.researched ? ifWithinBudget("writer")() : "tools"), ["tools", "writer", "budget"])
    .addConditionalEdges("tools", ifWithinBudget("research"), ["research", "budget"])
    .addEdge("writer", "verify")
    .addConditionalEdges(
      "verify",
      (state) => {
        if (state.next === "shown" || state.next === "review" || state.next === "partial") return "finalize";
        if (state.next === "research" || state.next === "writer") return ifWithinBudget(state.next)();
        return "withhold";
      },
      ["finalize", "research", "writer", "withhold", "budget"]
    )
    .addConditionalEdges("budget", (state) => (state.route?.report ? "report" : END), ["report", END])
    // Lesson 21: a reviewer only ever sees a draft that passed the Verifier.
    // A report runs first whatever the tier, so a draft request (raised to review) never drops it.
    .addConditionalEdges("finalize", (state) => (state.route?.report ? "report" : state.route?.tier === "review" ? "submit" : END), ["submit", "report", END])
    .addConditionalEdges("withhold", (state) => (state.route?.report ? "report" : END), ["report", END])
    // A withheld reply is never a draft for a reviewer.
    .addConditionalEdges("report", (state) => (state.route?.tier === "review" && state.next !== "withheld" ? "submit" : END), ["submit", END])
    .addEdge("submit", "review")
    .addEdge("review", END)
    .addEdge("safety", END)
    .addEdge("stop", END)
    .compile({ checkpointer });
}

type Graph = ReturnType<typeof buildGraph>;

export type Turn = {
  threadId: string;
  // Lesson 13: where review items go. Left out by scripts, whose threads are thrown away.
  inbox?: ReviewInbox;
  // Lesson 11: who is asking, from the signed-in user's token. Tools read it from the run config.
  user: Identity;
  messages?: ChatMessage[];
  resume?: ApprovalDecision;
  // Lesson 16: the day the labels are read for, when an event names one.
  today?: string;
};

// route is the tier this turn took (null when the input check refused before any routing).
export type TurnResult = { messages: ChatMessage[]; waitingForApproval: boolean; route: Route | null };

// Runs one turn and translates LangGraph's stream into the events the chat UI reads:
// messages/partial while the model types, updates (with any pause), and values at the end.
export async function runGraph(graph: Graph, turn: Turn, emit: (event: StreamEvent) => void): Promise<TurnResult> {
  // A resume carries the reviewer's decision back to the paused review node.
  const input: Parameters<Graph["stream"]>[0] = turn.resume
    ? (new Command({ resume: turn.resume }) as unknown as Parameters<Graph["stream"]>[0])
    : // A new question starts with no tier and no deadline from the last one.
      {
        messages: turn.messages ?? [],
        route: null,
        dueAt: null,
        today: turn.today ?? TODAY,
        facts: null,
        evidence: [],
        missing: [],
        researched: false,
        gaps: [],
        answer: null,
        writeProblem: null,
        tries: 0,
        verdict: null,
        next: null,
        refused: []
      };
  const stream = await graph.stream(input, {
    configurable: { thread_id: turn.threadId, user: turn.user, inbox: turn.inbox },
    streamMode: ["custom", "updates", "values"]
  });
  let messages: ChatMessage[] = [];
  let waitingForApproval = false;
  let route: Route | null = null;
  for await (const [mode, chunk] of stream) {
    if (mode === "custom") {
      emit({ event: "messages/partial", data: [chunk] });
    } else if (mode === "updates") {
      const pause = (chunk as { __interrupt__?: Array<{ id?: string; value: unknown }> }).__interrupt__;
      waitingForApproval = Boolean(pause?.length);
      emit({
        event: "updates",
        data: pause ? { __interrupt__: pause.map((item) => ({ id: item.id, value: item.value, resumable: true })) } : chunk
      });
    } else if (mode === "values") {
      // When the graph pauses, LangGraph sends a values chunk that holds only __interrupt__.
      messages = (chunk as Partial<GraphState>).messages ?? messages;
      route = (chunk as Partial<GraphState>).route ?? route;
      emit({ event: "values", data: chunk });
    }
  }
  return { messages, waitingForApproval, route };
}

export async function readThread(graph: Graph, threadId: string) {
  const state = await graph.getState({ configurable: { thread_id: threadId } });
  return {
    messages: ((state.values as Partial<GraphState>).messages ?? []) as ChatMessage[],
    runs: (state.values as Partial<GraphState>).runs ?? {},
    interrupts: state.tasks.flatMap((task) =>
      task.interrupts.map((item) => ({ id: item.id, value: item.value, resumable: true }))
    )
  };
}
