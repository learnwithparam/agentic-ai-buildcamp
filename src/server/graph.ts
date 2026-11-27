import type { ReviewStatus } from "./reviews";
import type OpenAI from "openai";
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
import type { ClaimCheck } from "./citations.claims";
import { checkCitations, describeProblem, evidenceOf, EVIDENCE_TOOLS, parseCitations, WITHHELD_REPLY, type CitationProblem } from "./citations";
import { env } from "./env";
import { timed, TURN_BUDGET, withinBudget, type TurnBudget } from "./ops/meter";
import { streamModelTurn, toOpenAIMessages } from "./stream-model";
import type { Identity } from "./users";
import type { Route } from "./tiers";
import type { EvidencePack, IntakeFacts } from "./agents";
import type { SpecialSituation } from "./safety/detect";
import { TODAY, TOOL_DEFINITIONS } from "./tools";

// The agent graph. The router sorts the question into a risk tier (lesson 13, see buildGraph).
// Research calls the model for lookups and the tools node runs them, until Research says it is
// done. The Writer then answers with tools switched off. A draft waits for a medical reviewer.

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
  researched: Annotation<boolean>({ reducer: (_current, next) => next, default: () => false })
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

// The Writer (lesson 21 grows it into its own agent): it answers from what Research found, with
// the tools off, and streams to the chat. Research has already gathered, so it never searches.
export async function writerStep(
  openai: OpenAI,
  system: string,
  state: GraphState,
  config: LangGraphRunnableConfig
): Promise<Partial<GraphState>> {
  const reply = await timed("answer", () =>
    streamModelTurn(
      openai,
      { model: env.openaiModel, messages: toOpenAIMessages(system, state.messages), tools: TOOL_DEFINITIONS, allowTools: false },
      (partial) => config.writer?.(partial)
    )
  );
  return { messages: [reply] };
}

// Lesson 21. The answer is checked against the sections the search returned before it is final.
// A failing answer gets one rewrite, with the problems spelled out and the tools off; the rewrite
// streams over the first answer in the chat, under the same message id. If the rewrite fails too,
// the doctor gets WITHHELD_REPLY instead. Either way the check, not the model, has the last word.
// rewrite is the model's second answer, kept so a withheld one can be read in the trace.
export type CitationOutcome = {
  outcome: "passed" | "rewritten" | "withheld";
  problems: CitationProblem[];
  afterRewrite: CitationProblem[];
  rewrite?: string;
};

// Fix 5. The rewrite answers from what was found, in this turn or an earlier one, and names any
// fact the sections lack. It withholds only when no section found is about the question: told to
// write INSUFFICIENT_CONTEXT whenever the sections "do not answer", a follow-up that needed one
// more fact lost the whole answer (session 071bcc7a, 25 Nov 2026).
export function rewriteFeedback(problems: CitationProblem[]): string {
  return [
    "The desk's citation check stopped your answer before it reached the doctor:",
    ...problems.map((problem) => `- ${describeProblem(problem)}`),
    "Write the whole answer again from the active label sections found so far in this conversation, citing each fact as [doc_id, section].",
    "Keep every fact those sections support. If the question needs a fact they do not hold, say which fact the label sections found do not cover, in a sentence with no number.",
    "Write INSUFFICIENT_CONTEXT only when none of the sections found is about the question."
  ].join("\n");
}

// A reply that cites nothing, starts with no code and ends by asking the doctor something is a
// follow-up question, so code starts it with ASK_FOLLOW_UP. The prompt says to, and the model left
// it out on 1 of 3 AMBIGUOUS-01 runs (27 Nov 2026); the chat and the evals read the code. A code is
// any leading UPPER_SNAKE word (faults/score.ts lists them; it imports this file, so it is not imported here).
export const FOLLOW_UP_CODE = "ASK_FOLLOW_UP";
export function stampFollowUp(text: string): string {
  const reply = text.trim();
  if (!reply.endsWith("?") || parseCitations(reply).length || /^[A-Z]+(?:_[A-Z]+)+\b/.test(reply)) return text;
  return `${FOLLOW_UP_CODE} ${reply}`;
}

// The checked answer, with the follow-up code added when it is a question (stampFollowUp).
function stamped(message: AiMessage, config: LangGraphRunnableConfig): Partial<GraphState> {
  const text = aiText(message);
  const final = stampFollowUp(text);
  if (final === text) return { messages: [message] };
  const replaced: AiMessage = { ...message, content: [{ type: "text", text: final }], tool_calls: [] };
  config.writer?.(replaced);
  return { messages: [replaced] };
}

export async function citeStep(
  openai: OpenAI,
  system: string,
  state: GraphState,
  config: LangGraphRunnableConfig,
  onChecked: (result: CitationOutcome) => void = () => {},
  claimCheck?: ClaimCheck
): Promise<Partial<GraphState>> {
  const answer = last(state, "ai");
  if (!answer) return {};
  const { retrieved, asked } = evidenceOf(state.messages);
  // The number check, then each claim's quote and the support judge (citations.claims.ts).
  const checked = async (text: string) => [...checkCitations(text, retrieved, asked, state.today), ...((await claimCheck?.(text, retrieved, asked, state.today)) ?? [])];
  const problems = await timed("claim_check", () => checked(aiText(answer)));
  if (!problems.length) {
    onChecked({ outcome: "passed", problems, afterRewrite: [] });
    return stampFollowUp(aiText(answer)) === aiText(answer) ? {} : stamped(answer, config);
  }
  const feedback = rewriteFeedback(problems);
  const rewrite = await timed("citation_retry", () =>
    streamModelTurn(
      openai,
      {
        model: env.openaiModel,
        messages: [...toOpenAIMessages(system, state.messages), { role: "user", content: feedback }],
        tools: TOOL_DEFINITIONS,
        allowTools: false
      },
      (partial) => config.writer?.({ ...partial, id: answer.id })
    )
  );
  const afterRewrite = await timed("claim_check_retry", () => checked(aiText(rewrite)));
  if (!afterRewrite.length) {
    onChecked({ outcome: "rewritten", problems, afterRewrite, rewrite: aiText(rewrite) });
    return stamped({ ...rewrite, id: answer.id, tool_calls: [] }, config);
  }
  onChecked({ outcome: "withheld", problems, afterRewrite, rewrite: aiText(rewrite) });
  const withheld: AiMessage = { id: answer.id, type: "ai", content: [{ type: "text", text: WITHHELD_REPLY }], tool_calls: [] };
  config.writer?.(withheld);
  return { messages: [withheld] };
}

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

type Nodes = { router: Node; research: Node; tools: Node; writer: Node; cite: Node; submit: Node; review: Node; report: Node; safety: Node; stop: Node };

// START -> router -> answer: research <-> tools, writer -> cite -> END
//                    (a special situation with no harm: cite -> report, to the safety inbox -> END, or -> submit on review)
//                 -> review: research <-> tools, writer -> cite -> submit -> review (waits for a human) -> END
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
    .addNode("cite", nodes.cite)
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
    .addEdge("writer", "cite")
    .addConditionalEdges("budget", (state) => (state.route?.report ? "report" : END), ["report", END])
    // Lesson 21: a reviewer only ever sees a draft that passed the citation check.
    // A report runs first whatever the tier, so a draft request (raised to review) never drops it.
    .addConditionalEdges("cite", (state) => (state.route?.report ? "report" : state.route?.tier === "review" ? "submit" : END), ["submit", "report", END])
    .addConditionalEdges("report", (state) => (state.route?.tier === "review" ? "submit" : END), ["submit", END])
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
      { messages: turn.messages ?? [], route: null, dueAt: null, today: turn.today ?? TODAY, facts: null, evidence: [], missing: [], researched: false };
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
