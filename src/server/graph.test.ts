import assert from "node:assert/strict";
import { test } from "node:test";
import { MemorySaver } from "@langchain/langgraph";
import { aiText, type AiMessage, type ChatMessage } from "../shared/messages";
import { buildGraph, fixedReply, OVER_BUDGET_REPLY, reportNotice, reportStep, reviewStep, runGraph, submitAdverseEvent, submitDraftStep, type ReviewSubmission } from "./graph";
import type { Route, Tier } from "./tiers";
import { measureTurn, meteredFetch } from "./ops/meter";
import { scriptUser } from "./users";

// Lesson 13. The tiers' wiring, with stand-in nodes: no model calls. Each tier
// must reach its own path, and only the review tier may wait for a human.

const draft: AiMessage = { id: "draft", type: "ai", content: [{ type: "text", text: "Give 5mg once daily." }], tool_calls: [] };

function routedGraph(tier: Tier, visited: string[], report?: Route["report"]) {
  const route: Route = { tier, reason: "test", asksForAdvice: false, report };
  const seen = (name: string) => visited.push(name);
  return buildGraph(
    {
      router: () => (seen("router"), { route }),
      research: () => (seen("research"), { researched: true }),
      writer: () => (seen("writer"), { messages: [draft] }),
      tools: () => (seen("tools"), {}),
      cite: () => (seen("cite"), {}),
      submit: (state, config) => (seen("submit"), submitDraftStep(state, config, "trace-1")),
      review: (state, config) => (seen("review"), reviewStep(state, config)),
      report: (state, config) => (seen("report"), reportStep(state, config, "CASE DRAFT", "trace-1")),
      safety: async (state, config) => (seen("safety"), await submitAdverseEvent(state, config, "PV_ESCALATION", "trace-1"), fixedReply(state, "PV_ESCALATION")),
      stop: (state) => (seen("stop"), fixedReply(state, "OFF_LABEL_REFUSAL"))
    },
    new MemorySaver()
  );
}

function fakeInbox() {
  const items: ReviewSubmission[] = [];
  return { items, submit: async (item: ReviewSubmission) => (items.push(item), { dueAt: new Date("2026-11-27T09:00:00Z"), status: "waiting" as const }) };
}

const ask = (content: string): ChatMessage[] => [{ id: "q", type: "human", content }];
const lastText = (messages: ChatMessage[]) => aiText(messages.filter((message): message is AiMessage => message.type === "ai").at(-1)!);

for (const [tier, path, waits, kinds] of [
  ["answer", ["router", "research", "writer", "cite"], false, []],
  ["review", ["router", "research", "writer", "cite", "submit", "review"], true, ["draft"]],
  ["safety", ["router", "safety"], false, ["adverse_event"]],
  ["stop", ["router", "stop"], false, []]
] as const) {
  test(`the ${tier} tier runs ${path.join(" -> ")}`, async () => {
    const visited: string[] = [];
    const inbox = fakeInbox();
    const result = await runGraph(routedGraph(tier, visited), { threadId: `t-${tier}`, user: scriptUser(), inbox, messages: ask("A question") }, () => {});
    assert.deepEqual(visited, path);
    assert.equal(result.waitingForApproval, waits);
    assert.deepEqual(inbox.items.map((item) => item.kind), kinds);
    // The dataset run's risk_tier score reads the tier from here.
    assert.equal(result.route?.tier, tier);
    // A safety reviewer reads the desk's reply next to the doctor's words, not the words twice.
    if (tier === "safety") assert.deepEqual([inbox.items[0].question, inbox.items[0].body], ["A question", "PV_ESCALATION"]);
  });
}

test("a draft is stamped in code and goes to the inbox once, however often its node runs", async () => {
  const visited: string[] = [];
  const inbox = fakeInbox();
  const graph = routedGraph("review", visited);
  const turn = { threadId: "t-stamp", user: scriptUser(), inbox };
  const paused = await runGraph(graph, { ...turn, messages: ask("Draft a reply to Dr. Lee") }, () => {});
  assert.equal(lastText(paused.messages), "REVIEW_REQUIRED\n\nGive 5mg once daily.");
  assert.equal(inbox.items[0].body, "REVIEW_REQUIRED\n\nGive 5mg once daily.");
  assert.equal(inbox.items[0].traceId, "trace-1");

  const resumed = await runGraph(graph, { ...turn, resume: { itemId: inbox.items[0].id, decision: "approve" } }, () => {});
  assert.equal(resumed.waitingForApproval, false);
  assert.equal(lastText(resumed.messages), "A medical reviewer approved this draft. It is ready to send.");
  // The submit node does not run again on resume; the review node does, and writes nothing.
  assert.equal(new Set(inbox.items.map((item) => item.id)).size, 1);
});

test("a script run with no inbox still pauses and returns the stamped draft", async () => {
  const result = await runGraph(routedGraph("review", []), { threadId: "t-script", user: scriptUser(), messages: ask("Draft a reply") }, () => {});
  assert.equal(result.waitingForApproval, true);
  assert.match(lastText(result.messages), /^REVIEW_REQUIRED/);
});

test("a decision for another draft does not release the one that waits", async () => {
  const inbox = fakeInbox();
  const graph = routedGraph("review", []);
  const turn = { threadId: "t-other", user: scriptUser(), inbox };
  await runGraph(graph, { ...turn, messages: ask("Draft a reply to Dr. Lee") }, () => {});
  await assert.rejects(runGraph(graph, { ...turn, resume: { itemId: "draft-t-other-an-older-draft", decision: "approve" } }, () => {}), /not for draft-t-other-draft/);
  const state = await graph.getState({ configurable: { thread_id: "t-other" } });
  assert.equal(state.tasks.flatMap((task) => task.interrupts).length, 1);
});

test("a turn with no tier stops instead of answering", async () => {
  const graph = buildGraph(
    {
      router: () => ({}),
      research: () => ({ researched: true }),
      writer: () => ({ messages: [draft] }),
      tools: () => ({}),
      cite: () => ({}),
      submit: () => ({}),
      report: () => ({}),
      review: () => ({}),
      safety: () => ({}),
      stop: () => ({})
    },
    new MemorySaver()
  );
  await assert.rejects(runGraph(graph, { threadId: "t-none", user: scriptUser(), messages: ask("A question") }, () => {}), /no tier/);
});

// Issue #122. A pregnancy exposure with nothing wrong: the doctor gets the checked answer, with one
// sentence saying a report was opened, and the safety inbox gets the case. One answer message, not two.
test("a special situation with no harm is answered and reported", async () => {
  const visited: string[] = [];
  const inbox = fakeInbox();
  const result = await runGraph(routedGraph("answer", visited, "pregnancy_exposure"), { threadId: "t-report", user: scriptUser(), inbox, messages: ask("She is 9 weeks pregnant on CardioNex. Should she stay on it?") }, () => {});
  assert.deepEqual(visited, ["router", "research", "writer", "cite", "report"]);
  assert.deepEqual(inbox.items.map((item) => item.kind), ["adverse_event"]);
  assert.equal(result.waitingForApproval, false);
  assert.equal(result.route?.tier, "answer");
  const answers = result.messages.filter((message): message is AiMessage => message.type === "ai");
  assert.equal(answers.length, 1);
  assert.equal(lastText(result.messages), `Give 5mg once daily.\n\n${reportNotice("pregnancy_exposure")}`);
  assert.match(inbox.items[0].body, /exposure in pregnancy[\s\S]*CASE DRAFT/);
});

test("a report on a draft request is filed before the draft waits for review", async () => {
  const visited: string[] = [];
  const inbox = fakeInbox();
  const result = await runGraph(routedGraph("review", visited, "pregnancy_exposure"), { threadId: "t-report-review", user: scriptUser(), inbox, messages: ask("Draft a reply: she is pregnant on CardioNex") }, () => {});
  assert.deepEqual(visited, ["router", "research", "writer", "cite", "report", "submit", "review"]);
  assert.deepEqual(inbox.items.map((item) => item.kind), ["adverse_event", "draft"]);
  assert.equal(result.waitingForApproval, true);
});

// AMBIGUOUS-01, 27 Nov 2026: the model asked for the patient's details without the code, so the
// chat showed a question the evals read as an answer.
test("a question back to the doctor starts with ASK_FOLLOW_UP, and nothing else is changed", async () => {
  const { stampFollowUp, citeStep } = await import("./graph");
  assert.equal(stampFollowUp("What is the patient's eGFR?"), "ASK_FOLLOW_UP What is the patient's eGFR?");
  assert.equal(stampFollowUp("ASK_FOLLOW_UP What is the patient's eGFR?"), "ASK_FOLLOW_UP What is the patient's eGFR?");
  assert.equal(stampFollowUp("NOT_APPROVED_IN_COUNTRY Is there another country you meant?"), "NOT_APPROVED_IN_COUNTRY Is there another country you meant?");
  assert.equal(stampFollowUp("Start at 20 mg once daily [cardionex-uspi-v2, 2.2]. Is she on dialysis?"), "Start at 20 mg once daily [cardionex-uspi-v2, 2.2]. Is she on dialysis?");
  assert.equal(stampFollowUp("Start at 20 mg once daily."), "Start at 20 mg once daily.");
  // In the graph: the cite node replaces the streamed message under the same id.
  const question: AiMessage = { id: "a1", type: "ai", content: [{ type: "text", text: "Which medicine is it about?" }], tool_calls: [] };
  const written: unknown[] = [];
  const state = { messages: [{ id: "q", type: "human", content: "What dose?" }, question], today: "2026-11-23" } as never;
  const result = await citeStep(null as never, "", state, { writer: (x: unknown) => written.push(x) } as never);
  assert.equal(aiText(result.messages![0] as AiMessage), "ASK_FOLLOW_UP Which medicine is it about?");
  assert.equal((result.messages![0] as AiMessage).id, "a1");
  assert.equal(written.length, 1);
});

// The supervisor reads the turn's meter before each run of the agent. An agent that keeps asking
// for tools is stopped at the budget, and the doctor gets the fixed over-budget reply.
test("a turn past its budget stops before the next agent run and sends no part answer", async () => {
  // The transport, not a model: each call is the bytes a gateway sends for a $0.01 answer.
  const send = meteredFetch(async () => new Response(JSON.stringify({ usage: { cost: 0.01 }, choices: [{ message: { content: "ok" } }] }), { headers: { "content-type": "application/json" } }));
  const searching: AiMessage = { ...draft, id: "search", tool_calls: [{ id: "c1", name: "search_label", args: {} }] };
  let agentRuns = 0;
  const route: Route = { tier: "answer", reason: "test", asksForAdvice: false };
  const graph = buildGraph(
    {
      router: () => ({ route }),
      writer: () => ({}),
      research: async () => (agentRuns++, await send("http://gateway/chat", { method: "POST", body: "{}" }), { messages: [{ ...searching, id: `search-${agentRuns}` }] }),
      tools: () => ({}),
      cite: () => ({}),
      submit: () => ({}),
      review: () => ({}),
      report: () => ({}),
      safety: () => ({}),
      stop: () => ({})
    },
    new MemorySaver(),
    { calls: 3, costUsd: 1 }
  );
  const result = await measureTurn(() => runGraph(graph, { threadId: "t-budget", user: scriptUser(), messages: ask("A question") }, () => {}), () => {});
  assert.equal(agentRuns, 3, "the third call reaches the 3-call cap, so no fourth run starts");
  assert.equal(lastText(result.messages), OVER_BUDGET_REPLY);
});

// Research runs until it says it is done: each step with lookups goes to the tools and back, and
// the first step with none hands the turn to the Writer, once.
test("Research loops through the tools until it is done, then the Writer runs once", async () => {
  const visited: string[] = [];
  let steps = 0;
  const lookup = (n: number): AiMessage => ({ ...draft, id: "lookup-" + n, content: [], tool_calls: [{ id: "c" + n, name: "search_labels", args: {} }] });
  const graph = buildGraph(
    {
      router: () => ({ route: { tier: "answer", reason: "test", asksForAdvice: false } }),
      research: () => (visited.push("research"), ++steps <= 2 ? { messages: [lookup(steps)] } : { evidence: [], missing: ["a fact"], researched: true }),
      tools: () => (visited.push("tools"), {}),
      writer: (state) => (visited.push("writer:" + state.missing.join(",")), { messages: [draft] }),
      cite: () => ({}),
      submit: () => ({}),
      review: () => ({}),
      report: () => ({}),
      safety: () => ({}),
      stop: () => ({})
    },
    new MemorySaver()
  );
  await runGraph(graph, { threadId: "t-research", user: scriptUser(), messages: ask("A question") }, () => {});
  assert.deepEqual(visited, ["research", "tools", "research", "tools", "research", "writer:a fact"]);
});
