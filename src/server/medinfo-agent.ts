import { randomUUID } from "node:crypto";
import { MemorySaver, type BaseCheckpointSaver, type LangGraphRunnableConfig } from "@langchain/langgraph";
import { observeOpenAI } from "@langfuse/openai";
import { getActiveTraceId, observe, propagateAttributes, updateActiveObservation } from "@langfuse/tracing";
import { LangfuseClient } from "@langfuse/client";
import { aiText, type AiMessage, type ChatMessage, type StreamEvent } from "../shared/messages";
import { env } from "./env";
import { checkInput, modelClient, STAGE_MODEL } from "./gateway";
import {
  buildGraph,
  finalizeStep,
  fixedReply,
  outcomeOf,
  readThread,
  reviewStep,
  runGraph,
  submitAdverseEvent,
  reportStep,
  submitDraftStep,
  toolsStep,
  userOf,
  verifyStep,
  withholdStep,
  writerStep,
  type CitationOutcome,
  type GraphState,
  type Turn
} from "./graph";
import { LABEL_SECTIONS, labelInForce } from "./labels";
import { readableDocuments } from "./permissions";
import { PhiVault, pseudonymise, type SpanFinder } from "./phi";
import { reviewerDraft } from "./safety/draft";
import { labelLimits, limitsText } from "./safety/reference";
import { approvedUses, ASK_WHICH_MEDICINE, notApprovedReply, readIntake, readMessage, reportingProcedure, routerInput, safetyReply, stopReply } from "./tiers";
import { detectEvent } from "./safety/detect";
import type { Turn as SearchTurn } from "./rag/rewrite";
import { executeTool } from "./tools";
import type { ReviewItem } from "./reviews";
import { scriptUser, TENANTS, type Identity } from "./users";
import { DESK_PROMPT, deskFacts, fillDeskPrompt } from "./desk-prompt";
import { judgeWithModel, numbersIn, verify } from "./verifier";
import { writeAnswer } from "./writer";
import { evidencePack, RESEARCH, RESEARCH_TOOLS, researchStep, researchSystem } from "./research";
import { readPrompt } from "./prompt-store";
import { measureTurn, timed } from "./ops/meter";
import { scoreTurn } from "./ops/metrics";
import { answerRun } from "../shared/run";

// Lesson 01's prompt. The variants in scripts/prompt-variants.ts grow from it; since fix 3 the app
// falls back to DESK_PROMPT (src/server/desk-prompt.ts) when Langfuse is down.
// checkpoint-sync:begin system-prompt
export const SYSTEM_PROMPT = `You are the HCP Medical Information Agent for pharma_a.
Doctors and pharmacists ask you about CardioNex.

Call get_desk_rules first. Then call search_labels with the medicine, the patient detail and the country.
Make every search you need in that one step; after it you answer.
Answer from the label text you found, and cite each fact as [doc_id, section].
When asked to draft a reply to a doctor, write the full draft. A medical reviewer approves it before it is sent.

Keep it short and clear.
`;
// checkpoint-sync:end system-prompt

const langfuse = new LangfuseClient();

// Lesson 18. The release gate pins the agent to the one prompt version it tests. A pinned prompt
// that cannot be read is an error, never the built-in fallback, so a gate cannot pass on a prompt
// it did not test. Unpinned, the app reads the label it is deployed with, and falls back if
// Langfuse is down so a doctor still gets an answer.
let pinnedVersion: number | undefined;
export function usePromptVersion(version: number) {
  pinnedVersion = version;
}

async function getPrompt() {
  if (pinnedVersion !== undefined) return langfuse.prompt.get(env.langfusePromptName, { version: pinnedVersion });
  try { return await langfuse.prompt.get(env.langfusePromptName, { label: env.langfusePromptLabel }); }
  catch { return null; }
}

function latestQuestion(messages: ChatMessage[]) {
  return [...messages].reverse().find((message) => message.type === "human")?.content ?? "";
}

// What was said before the latest question: the doctor's words and the desk's replies, no tool
// output. search_labels reads it to write a follow-up out in full.
export function earlierTurns(messages: ChatMessage[]): SearchTurn[] {
  const last = messages.map((message) => message.type).lastIndexOf("human");
  return messages.slice(0, Math.max(last, 0)).flatMap((message): SearchTurn[] => {
    if (message.type === "human") return [{ role: "user", content: message.content }];
    if (message.type === "ai" && aiText(message)) return [{ role: "assistant", content: aiText(message) }];
    return [];
  });
}

const toolName = (tool: (typeof RESEARCH_TOOLS)[number]) => (tool.type === "function" ? tool.function.name : "");

const outOfScope = (text: string): AiMessage => ({ id: `out-of-scope-${randomUUID()}`, type: "ai", content: [{ type: "text", text }], tool_calls: [] });

// Lesson 13. Identifiers leave the doctor's words before the trace, the model or the checkpoint
// sees them: each becomes a placeholder ([PATIENT_1]) that stays the same for the whole thread.
// Only the newest human messages arrive here; older ones were scrubbed on their turn. The map from
// placeholder back to the words stays in this process (the vault), and restore() reads it on the
// way out, so the doctor reads their own words and nothing stored holds them.
const vaults = new Map<string, PhiVault>();
const MAX_VAULTS = 5000;

function vaultFor(threadId: string): PhiVault {
  let vault = vaults.get(threadId);
  if (!vault) {
    vault = new PhiVault();
    if (vaults.size >= MAX_VAULTS) vaults.delete(vaults.keys().next().value!);
  }
  vaults.delete(threadId);
  vaults.set(threadId, vault);
  return vault;
}

async function scrubbed(messages: ChatMessage[] | undefined, vault: PhiVault, find?: SpanFinder): Promise<ChatMessage[] | undefined> {
  if (!messages) return messages;
  const out: ChatMessage[] = [];
  for (const message of messages) {
    out.push(message.type === "human" ? { ...message, content: (await pseudonymise(message.content, vault, find)).text } : message);
  }
  return out;
}
// Step 2B. Adds the record of how the reply in this update was made, under the reply's id.
type GraphUpdate = Partial<GraphState>;
function withRun(state: GraphState, update: GraphUpdate, route = state.route, check: CitationOutcome | null = null): GraphUpdate {
  // The reply this update writes, else (a check that passed changes nothing) the answer just written.
  const reply = [...state.messages, ...(update.messages ?? [])].at(-1);
  if (reply?.type !== "ai" || reply.tool_calls.length) return update;
  // The chat folds a turn's tool calls and reply into one bubble, named by its first message, so
  // the record goes under every model message of the turn (seen in the browser, 26 Nov 2026).
  const turn = [...state.messages, ...(update.messages ?? [])];
  const ids = new Set(turn.slice(turn.map((message) => message.type).lastIndexOf("human") + 1).filter((message) => message.type === "ai").map((message) => message.id));
  const run = answerRun(state.messages, route, check);
  return { ...update, runs: Object.fromEntries([...ids].map((id) => [id, run])) };
}
const REMOVED = /\[(?:record number|email|ID number|phone number) removed\]|\[(?:MRN|EMAIL|ID|PHONE|PATIENT|DOB|ADDRESS)_\d+\]/;

// Lesson 21: the check's outcome is a score on the trace, so Langfuse can count how often an
// answer was rewritten or withheld. Sent in the background: the doctor's answer never waits on
// Langfuse. Awaited, a slow or dropped Langfuse connection failed the whole turn (26 Nov 2026).
function scoreOutcome(outcome: CitationOutcome) {
  const traceId = getActiveTraceId();
  if (!traceId) return;
  langfuse.score.create({ traceId, name: "citations", value: outcome.outcome, dataType: "CATEGORICAL" });
  void langfuse.score.flush().catch((error: Error) => console.warn(`The citations score was not sent: ${error.message}`));
}

// The numbers the doctor gave in this thread (an eGFR, a weight): facts about the patient, which an
// answer may repeat without a label quote.
const doctorWords = (messages: ChatMessage[]) => messages.flatMap((message) => (message.type === "human" ? [message.content] : [])).join("\n");
const givenNumbers = (messages: ChatMessage[]) => new Set(messages.flatMap((message) => (message.type === "human" ? numbersIn(message.content) : [])));

// One agent, two homes for its threads. The web app passes PostgresSaver, so a paused draft
// survives a restart; scripts pass MemorySaver, because their threads are thrown away after one answer.
export function createMedinfoAgent(checkpointer: BaseCheckpointSaver, options: { phiFinder?: SpanFinder } = {}) {
  const graph = buildGraph(
    {
      router: observe(
        async (state, config) => {
          // Fix 6: exactly what the router model is given, the latest message with earlier turns as context.
          updateActiveObservation({ input: routerInput(state.messages) });
          // Lesson 10: a request the desk never answers gets its reply here, with no model call.
          const refusal = checkInput(latestQuestion(state.messages));
          if (refusal) {
        const reply = outOfScope(refusal);
        return { messages: [reply], runs: { [reply.id]: answerRun(state.messages, { tier: "stop", reason: "outside what the desk answers, refused before any model call" }, null) } };
      }
          const user = userOf(config);
          const readable = await readableDocuments(user);
          const question = latestQuestion(state.messages);
          const { facts, route, askFirst } = await timed("router", () =>
            readMessage(
              readIntake(observeOpenAI(modelClient(), { generationName: "intake" }), state.messages, approvedUses(readable, LABEL_SECTIONS), TENANTS[user.tenantId]?.medicines ?? []),
              detectEvent(observeOpenAI(modelClient(), { generationName: "safety-second-pass" }), STAGE_MODEL, question)
            )
          );
          updateActiveObservation({ output: { facts, route } });
          if (askFirst) {
            const reply = outOfScope(ASK_WHICH_MEDICINE);
            const asked = { ...route, reason: `${route.reason} (asked which medicine first: the question names none)` };
            return { route: asked, messages: [reply], runs: { [reply.id]: answerRun(state.messages, asked, null) } };
          }
          const listed = facts.medicine !== "none" && facts.medicine !== "other";
          const country = facts.country ?? user.country;
          if ((route.tier === "answer" || route.tier === "review") && listed && !labelInForce(facts.medicine, country, readable, state.today)) {
            const reply = outOfScope(notApprovedReply(facts.medicine, country));
            const stopped = { ...route, tier: "stop" as const, reason: `${facts.medicine} has no label in force in ${country}` };
            return { route: stopped, facts, messages: [reply], runs: { [reply.id]: answerRun(state.messages, stopped, null) } };
          }
          return { route, facts };
        },
        { name: "router", asType: "chain", captureInput: false }
      ),
      research: observe(
        async (state, config) => {
          updateActiveObservation({ input: { question: latestQuestion(state.messages), facts: state.facts, tools: RESEARCH_TOOLS.map(toolName), today: state.today } });
          const desk = deskFacts(userOf(config), state.today);
          const prompt = await readPrompt(RESEARCH);
          const system = researchSystem(prompt.text, { company: desk.company, medicines: desk.medicines, country: desk.country, today: state.today }, state.facts, state.gaps);
          const step = await researchStep(observeOpenAI(modelClient(), { generationName: "research", langfusePrompt: prompt.langfusePrompt }), system, state.messages, config);
          if (step.message) return { messages: [step.message], researched: false };
          const evidence = evidencePack(state.messages, state.today);
          updateActiveObservation({ output: { evidence: evidence.map((item) => `${item.doc_id} ${item.section}`), missing: step.missing } });
          return { evidence, missing: step.missing, researched: true };
        },
        { name: "research", asType: "agent", captureInput: false }
      ),
      writer: observe(
        async (state, config) => {
          updateActiveObservation({ input: { question: latestQuestion(state.messages), evidence: state.evidence.length, tries: state.tries, today: state.today } });
          const langfusePrompt = await getPrompt();
          const openai = observeOpenAI(modelClient(), { generationName: "writer", ...(langfusePrompt ? { langfusePrompt } : {}) });
          const system = fillDeskPrompt(langfusePrompt?.prompt ?? DESK_PROMPT, deskFacts(userOf(config), state.today));
          const update = await writerStep((current, feedback) => writeAnswer(openai, system, current.messages, current.evidence, feedback), state);
          updateActiveObservation({ output: { answer: update.answer, problem: update.writeProblem } });
          return update;
        },
        { name: "writer", asType: "agent", captureInput: false }
      ),
      verify: observe(
        async (state, config) => {
          const context = { today: state.today, country: state.facts?.country ?? userOf(config).country, given: givenNumbers(state.messages), asked: doctorWords(state.messages) };
          const update = await verifyStep((answer, pack) => verify(answer, pack, context, judgeWithModel(modelClient())), state);
          updateActiveObservation({ input: { answer: state.answer, sections: state.evidence.map((item) => `${item.doc_id} ${item.section}`) }, output: { verdict: update.verdict, next: update.next } });
          return update;
        },
        { name: "verify", asType: "evaluator", captureInput: false }
      ),
      finalize: (state, config) => {
        const outcome = outcomeOf(state);
        scoreOutcome(outcome);
        return withRun(state, finalizeStep(state, config), state.route, outcome);
      },
      withhold: (state, config) => {
        const outcome = outcomeOf(state);
        scoreOutcome(outcome);
        return withRun(state, withholdStep(state, config), state.route, outcome);
      },
      tools: observe(
        (state, config) => {
          // Fix 6: the calls the model asked for, each with its arguments.
          const calls = state.messages.at(-1)?.type === "ai" ? (state.messages.at(-1) as AiMessage).tool_calls : [];
          updateActiveObservation({ input: calls.map((call) => ({ name: call.name, args: call.args })) });
          return toolsStep(state, (name, args) => executeTool(name, args, userOf(config), state.today, earlierTurns(state.messages)));
        },
        { name: "tools", asType: "span", captureInput: false }
      ),
      submit: (state, config) => submitDraftStep(state, config, getActiveTraceId()),
      review: reviewStep,
      report: observe(
        async (state, config) => {
          const readable = await readableDocuments(userOf(config));
          const draft = await timed("safety_report", () =>
            reviewerDraft(observeOpenAI(modelClient(), { generationName: "safety-extract" }), env.openaiModel, latestQuestion(state.messages), `ae-${String(config.configurable?.thread_id ?? "unknown")}`, limitsText(labelLimits(readable, userOf(config).country, state.today))).catch((error: Error) => `CASE DRAFT NOT MADE: ${error.message}`)
          );
          return reportStep(state, config, draft, getActiveTraceId());
        },
        { name: "report", asType: "span", captureInput: false }
      ),
      safety: observe(
        async (state, config) => {
          updateActiveObservation({ input: state.messages.at(-1) });
          const readable = await readableDocuments(userOf(config));
          const reply = safetyReply({
            asksForAdvice: state.route?.asksForAdvice ?? false,
            removedIdentifiers: REMOVED.test(latestQuestion(state.messages)) ? 1 : 0,
            procedure: reportingProcedure(readable, LABEL_SECTIONS)
          });
          await timed("safety_report", async () => {
            // A failed extraction never stops the report: the reviewer then reads the doctor's words alone.
            const draft = await reviewerDraft(observeOpenAI(modelClient(), { generationName: "safety-extract" }), env.openaiModel, latestQuestion(state.messages), `ae-${String(config.configurable?.thread_id ?? "unknown")}`, limitsText(labelLimits(readable, userOf(config).country, state.today))).catch((error: Error) => `CASE DRAFT NOT MADE: ${error.message}`);
            await submitAdverseEvent(state, config, `${reply}\n\n${draft}`, getActiveTraceId());
          });
          return withRun(state, fixedReply(state, reply));
        },
        { name: "safety", asType: "span", captureInput: false }
      ),
      stop: (state) => withRun(state, fixedReply(state, stopReply(state.route?.basis)))
    },
    checkpointer
  );

  const runTurn = observe(
    async (turn: Turn, emit: (event: StreamEvent) => void) => {
      const vault = vaultFor(turn.threadId);
      const cleaned = { ...turn, messages: await scrubbed(turn.messages, vault, options.phiFinder) };
      const traceId = getActiveTraceId();
      // Lesson 11: the trace records who asked by id, company and country only. The doctor's
      // name and email stay in Keycloak; the trace input is the thread and the new messages.
      updateActiveObservation({ input: { threadId: turn.threadId, messages: cleaned.messages, resume: turn.resume } });
      // The doctor reads their own words: placeholders go back in on the way out, after the trace and the checkpoint have what they keep.
      const emitRestored = (event: StreamEvent) => emit(vault.restoreDeep(event));
      const result = await propagateAttributes(
        {
          sessionId: turn.threadId,
          // Lesson 11: filter Langfuse by user, company or country to see one desk's traffic.
          userId: turn.user.userId,
          metadata: { tenantId: turn.user.tenantId, country: turn.user.country },
          traceName: turn.resume ? "hcp-medinfo-review-decision" : "hcp-medinfo-chat-turn",
          tags: ["langfuse-workshop", "hcp-medinfo"]
        },
        // Lesson 23: latency, cost and structured-output failures of this turn, as scores on its trace.
        () => measureTurn(() => runGraph(graph, cleaned, emitRestored), (metrics) => scoreTurn(langfuse, traceId, metrics))
      );
      return result;
    },
    { name: "hcp-medinfo-chat-turn", asType: "agent", captureInput: false }
  );

  return {
    runTurn,
    readThread: async (threadId: string) => {
      const thread = await readThread(graph, threadId);
      const vault = vaults.get(threadId);
      return vault ? vault.restoreDeep(thread) : thread;
    }
  };
}

export type MedinfoAgent = ReturnType<typeof createMedinfoAgent>;

// Scripts (the dataset run, the error-analysis replays): one answer per throwaway thread.
const scripted = createMedinfoAgent(new MemorySaver());
export const runMedinfoTurn = scripted.runTurn;

export type ConversationLine = { role: "user" | "assistant"; content: string };

// Scripts (the dataset run) ask one conversation without the chat UI. When the graph
// pauses for a reviewer, the draft waiting for review is the answer.
export async function answerConversation(lines: ConversationLine[], user: Identity = scriptUser()): Promise<string> {
  return (await answerWithSources(lines, user)).answer;
}

// The same answer, plus the tool results the model read before it wrote it. The faithfulness
// judge (lesson 09) checks the answer against these, the same text Langfuse shows as the
// tool messages in the final generation's input.
export async function answerWithSources(
  lines: ConversationLine[],
  user: Identity = scriptUser()
): Promise<{ answer: string; sources: string[]; tier: string | null }> {
  const messages: ChatMessage[] = lines.map((line, index) =>
    line.role === "user"
      ? { id: `line-${index}`, type: "human", content: line.content }
      : { id: `line-${index}`, type: "ai", content: [{ type: "text", text: line.content }], tool_calls: [] }
  );
  const result = await runMedinfoTurn({ threadId: `script-${randomUUID()}`, user, messages }, () => {});
  const answers = result.messages.filter((message): message is AiMessage => message.type === "ai" && aiText(message) !== "");
  const sources = result.messages.flatMap((message) => (message.type === "tool" ? [message.content] : []));
  return { answer: answers.length ? aiText(answers[answers.length - 1]) : "", sources, tier: result.route?.tier ?? null };
}

// Lesson 13. The audit trail: every decision is a Langfuse score on the trace that raised the
// item, saying what was decided and by whom (the reviewer's id, never their name).
export async function recordDecision(item: ReviewItem) {
  if (!item.traceId) return;
  langfuse.score.create({
    traceId: item.traceId,
    name: "review_decision",
    value: item.status,
    dataType: "CATEGORICAL",
    comment: item.note ?? undefined,
    metadata: { itemId: item.id, kind: item.kind, decidedBy: item.decidedBy, decidedAt: item.decidedAt }
  });
  await langfuse.score.flush();
}
