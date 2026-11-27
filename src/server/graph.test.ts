import assert from "node:assert/strict";
import { test } from "node:test";
import { MemorySaver } from "@langchain/langgraph";
import { aiText, type AiMessage, type ChatMessage } from "../shared/messages";
import { buildGraph, finalizeStep, fixedReply, OVER_BUDGET_REPLY, reportNotice, reportStep, reviewStep, runGraph, submitAdverseEvent, submitDraftStep, verifyStep, withholdStep, writerStep, type ReviewSubmission } from "./graph";
import type { Answer, Verdict } from "./agents";
import { PART_LEFT_OUT, WITHHELD_REPLY } from "./citations";
import type { Route, Tier } from "./tiers";
import { measureTurn, meteredFetch } from "./ops/meter";
import { scriptUser } from "./users";

// Lesson 13. The tiers' wiring, with stand-in nodes: no model calls. Each tier
// must reach its own path, and only the review tier may wait for a human.

const draft: AiMessage = { id: "draft", type: "ai", content: [{ type: "text", text: "Give 5mg once daily." }], tool_calls: [] };
const answer: Answer = { outcome: "answered", sentences: [{ text: "Give 5mg once daily.", kind: "fact", evidence: [] }] };
const passes = async (): Promise<Verdict> => [{ sentence: 0, ok: true, reason: null }];
// The nodes past the Writer, with a check that passes every answer and the real reply steps.
const checked = {
  verify: (state: Parameters<typeof verifyStep>[1]) => verifyStep(passes, state),
  finalize: finalizeStep,
  withhold: withholdStep
};

function routedGraph(tier: Tier, visited: string[], report?: Route["report"]) {
  const route: Route = { tier, reason: "test", asksForAdvice: false, report };
  const seen = (name: string) => visited.push(name);
  return buildGraph(
    {
      router: () => (seen("router"), { route }),
      research: () => (seen("research"), { researched: true }),
      writer: () => (seen("writer"), { answer, tries: 1 }),
      tools: () => (seen("tools"), {}),
      verify: (state) => (seen("verify"), checked.verify(state)),
      finalize: (state, config) => (seen("finalize"), finalizeStep(state, config)),
      withhold: (state, config) => (seen("withhold"), withholdStep(state, config)),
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
  ["answer", ["router", "research", "writer", "verify", "finalize"], false, []],
  ["review", ["router", "research", "writer", "verify", "finalize", "submit", "review"], true, ["draft"]],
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
  await assert.rejects(runGraph(graph, { ...turn, resume: { itemId: "draft-t-other-an-older-draft", decision: "approve" } }, () => {}), /not for draft-t-other-reply-q/);
  const state = await graph.getState({ configurable: { thread_id: "t-other" } });
  assert.equal(state.tasks.flatMap((task) => task.interrupts).length, 1);
});

test("a turn with no tier stops instead of answering", async () => {
  const graph = buildGraph(
    {
      router: () => ({}),
      research: () => ({ researched: true }),
      writer: () => ({ answer, tries: 1 }),
      tools: () => ({}),
      ...checked,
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
  assert.deepEqual(visited, ["router", "research", "writer", "verify", "finalize", "report"]);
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
  assert.deepEqual(visited, ["router", "research", "writer", "verify", "finalize", "report", "submit", "review"]);
  assert.deepEqual(inbox.items.map((item) => item.kind), ["adverse_event", "draft"]);
  assert.equal(result.waitingForApproval, true);
});

// The supervisor's loop (docs/adr/0001-desk-agents.md), with plain functions for the Writer and the
// Verifier: no model. A writing fault goes back to the Writer with its verdict; no evidence for a
// sentence goes back to Research with that sentence; after MAX_TRIES answers the reply is withheld.
function loopGraph(verdicts: Verdict[], visited: string[], written: Answer = answer) {
  const route: Route = { tier: "answer", reason: "test", asksForAdvice: false };
  let checks = 0;
  return buildGraph(
    {
      router: () => ({ route }),
      research: (state) => (visited.push(`research:${state.gaps.join(",")}`), { researched: true }),
      tools: () => ({}),
      writer: (state) => writerStep(async (_s, feedback) => (visited.push(`writer:${feedback?.previous ? "feedback" : "first"}`), { answer: written, problem: null }), state),
      verify: (state) => verifyStep(async () => verdicts[checks++]!, state),
      finalize: finalizeStep,
      withhold: (state, config) => (visited.push("withhold"), withholdStep(state, config)),
      submit: () => ({}),
      review: () => ({}),
      report: () => ({}),
      safety: () => ({}),
      stop: () => ({})
    },
    new MemorySaver()
  );
}

test("a writing fault goes back to the Writer with its verdict, and the fixed answer is shown", async () => {
  const visited: string[] = [];
  const graph = loopGraph([[{ sentence: 0, ok: false, reason: "number_not_in_quote" }], [{ sentence: 0, ok: true, reason: null }]], visited);
  const result = await runGraph(graph, { threadId: "t-fix", user: scriptUser(), messages: ask("A question") }, () => {});
  assert.deepEqual(visited, ["research:", "writer:first", "writer:feedback"]);
  assert.equal(lastText(result.messages), "Give 5mg once daily.");
});

test("a sentence with no evidence goes back to Research with that sentence", async () => {
  const visited: string[] = [];
  const graph = loopGraph([[{ sentence: 0, ok: false, reason: "not_in_source" }], [{ sentence: 0, ok: true, reason: null }]], visited);
  await runGraph(graph, { threadId: "t-gap", user: scriptUser(), messages: ask("A question") }, () => {});
  assert.deepEqual(visited, ["research:", "writer:first", "research:Give 5mg once daily.", "writer:feedback"]);
});

test("an answer refused on every try is withheld, never shown", async () => {
  const visited: string[] = [];
  const refused: Verdict = [{ sentence: 0, ok: false, reason: "contradicted" }];
  const graph = loopGraph([refused, refused, refused], visited);
  const result = await runGraph(graph, { threadId: "t-withhold", user: scriptUser(), messages: ask("A question") }, () => {});
  assert.deepEqual(visited, ["research:", "writer:first", "writer:feedback", "withhold"]);
  assert.equal(lastText(result.messages), WITHHELD_REPLY);
  assert.equal(result.messages.filter((message) => message.type === "ai").length, 1);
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
      ...checked,
      research: async () => (agentRuns++, await send("http://gateway/chat", { method: "POST", body: "{}" }), { messages: [{ ...searching, id: `search-${agentRuns}` }] }),
      tools: () => ({}),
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
      writer: (state) => (visited.push("writer:" + state.missing.join(",")), { answer, tries: 1 }),
      ...checked,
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

test("on the last try the passed sentences are shown with a note, and a refused warning withholds it all", async () => {
  const two = (caution: boolean): Answer => ({
    outcome: "answered",
    sentences: [
      { text: "Give 5mg once daily.", kind: "fact", caution: false, evidence: [] },
      { text: "Do not give it with potassium.", kind: "fact", caution, evidence: [] }
    ]
  });
  const refusedSecond: Verdict = [{ sentence: 0, ok: true, reason: null }, { sentence: 1, ok: false, reason: "contradicted" }];
  const partial = await runGraph(loopGraph([refusedSecond, refusedSecond], [], two(false)), { threadId: "t-part", user: scriptUser(), messages: ask("A question") }, () => {});
  assert.equal(lastText(partial.messages), `Give 5mg once daily. ${PART_LEFT_OUT}`);
  const visited: string[] = [];
  const warned = await runGraph(loopGraph([refusedSecond, refusedSecond], visited, two(true)), { threadId: "t-warn", user: scriptUser(), messages: ask("A question") }, () => {});
  assert.equal(lastText(warned.messages), WITHHELD_REPLY);
  assert.equal(visited.at(-1), "withhold");
});
