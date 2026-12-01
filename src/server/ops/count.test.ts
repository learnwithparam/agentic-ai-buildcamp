import assert from "node:assert/strict";
import { test } from "node:test";

// The count of a turn's model calls, and what each stage of a turn took. No model runs here: the
// global fetch is the wire, and it sends back the bytes a gateway would send. Every module under
// test reaches the wire through the gateway's own fetch in src/server/gateway.ts.
// The wire below speaks OpenRouter's shape, so the provider is pinned whatever the student picked.
// The settings are read first: they override, and would otherwise undo the pin.
await import("../load-env");
process.env.MODEL_PROVIDER = "openrouter";
process.env.GATEWAY_KEY_EVAL_RUNNER = "test-key";
process.env.LANGFUSE_GATEWAY_URL = "http://gateway.test";

const { measureTurn, timed } = await import("./meter");
const { text, useService, embed, STAGES } = await import("../gateway");
const { standaloneQuery } = await import("../rag/rewrite");
const { gradePassages } = await import("../rag/grade");
const { judgeWithModel, verify } = await import("../verifier");
const { toolsStep } = await import("../graph");

useService("eval-runner");

type Sent = { url: string; body: Record<string, unknown> };
const sent: Sent[] = [];
const realFetch = globalThis.fetch;
const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
  sent.push({ url: String(url), body });
  if (String(url).endsWith("/embeddings")) return json({ data: [{ index: 0, embedding: new Array(1536).fill(0) }], usage: { prompt_tokens: 1, cost: 0.0001 } });
  const format = (body.response_format as { json_schema?: { name?: string } } | undefined)?.json_schema?.name;
  const content = format === "grades" ? '{"grades":{"1":3},"best":[1]}' : format === "verdicts" ? '{"verdicts":[{"sentence":0,"verdict":"supported"}]}' : "What is the dose?";
  return json({ id: "r", created: 0, model: "m", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, cost: 0.002 } });
}) as typeof fetch;
test.after(() => void (globalThis.fetch = realFetch));

const passage = { source: "doc", path: "1.1", text: "Start at 20 mg." };

test("a call made through the gateway by any module is counted, with its cost", async () => {
  let seen: Awaited<ReturnType<typeof measureTurn>> | undefined;
  let metrics: Parameters<Parameters<typeof measureTurn>[1]>[0] | undefined;
  await measureTurn(
    async () => {
      await text({ stage: "ready_check", name: "count-test", system: "s", messages: [{ role: "user", content: "hi" }] });
      await standaloneQuery("and for renal?", [{ role: "user", content: "CardioNex dose?" }]);
      await gradePassages("dose?", [passage]);
      await judgeWithModel()([], [{ index: 0, kind: "not_in_label", text: "The label does not say.", quotes: [] }], "");
      await embed(["dose"]);
    },
    (m) => void (metrics = m)
  );
  seen = undefined;
  assert.equal(seen, undefined);
  assert.equal(metrics!.calls, 5);
  assert.equal(metrics!.callsWithoutCost, 0);
  assert.ok(Math.abs(metrics!.costUsd - (4 * 0.002 + 0.0001)) < 1e-9);
});

test("a turn inside a turn adds its calls to the turn around it", async () => {
  let outer: Parameters<Parameters<typeof measureTurn>[1]>[0] | undefined;
  let inner: Parameters<Parameters<typeof measureTurn>[1]>[0] | undefined;
  await measureTurn(
    () => measureTurn(() => text({ stage: "ready_check", name: "count-test", system: "s", messages: [{ role: "user", content: "hi" }] }), (m) => void (inner = m)),
    (m) => void (outer = m)
  );
  assert.equal(inner!.calls, 1);
  assert.equal(outer!.calls, 1, "the outer turn saw no call: the inner meter hid it (the real run counted 0 calls)");
  assert.ok(outer!.costUsd > 0);
});

test("each stage a turn runs is timed, and the outer turn keeps the inner turn's stages", async () => {
  let outer: Parameters<Parameters<typeof measureTurn>[1]>[0] | undefined;
  await measureTurn(
    () => measureTurn(async () => { await timed("router", () => new Promise((r) => setTimeout(r, 20))); await timed("answer", async () => 1); }, () => {}),
    (m) => void (outer = m)
  );
  assert.deepEqual(outer!.stages.map((s) => s.stage), ["router", "answer"]);
  assert.ok(outer!.stages[0]!.seconds >= 0.015);
  assert.equal(await timed("router", async () => 7), 7, "outside a turn it only runs the work");
});

test("a stage that throws is still timed", async () => {
  let metrics: Parameters<Parameters<typeof measureTurn>[1]>[0] | undefined;
  await assert.rejects(
    measureTurn(() => timed("answer", async () => { throw new Error("boom"); }), (m) => void (metrics = m)),
    /boom/
  );
  assert.deepEqual(metrics!.stages.map((s) => s.stage), ["answer"]);
});

test("the tools of one model message run at the same time and keep the order of the calls", async () => {
  const call = (id: string, name: string) => ({ id, name, args: {} });
  const state = { messages: [{ id: "a", type: "ai", content: [], tool_calls: [call("1", "slow"), call("2", "fast")] }] } as never;
  const started = performance.now();
  const update = await toolsStep(state, async (name) => {
    await new Promise((r) => setTimeout(r, 120));
    return { ok: true, name };
  });
  assert.ok(performance.now() - started < 200, "the two tools ran one after another");
  assert.deepEqual((update.messages as Array<{ tool_call_id: string; name: string }>).map((m) => m.tool_call_id), ["1", "2"]);
  assert.equal((update.messages as Array<{ content: string }>)[0]!.content, JSON.stringify({ ok: true, name: "slow" }));
});

test("a stage that needs a short answer asks the model for a short answer", async () => {
  sent.length = 0;
  await standaloneQuery("and for renal?", [{ role: "user", content: "CardioNex dose?" }]);
  await gradePassages("dose?", [passage]);
  await judgeWithModel()([], [{ index: 0, kind: "not_in_label", text: "The label does not say.", quotes: [] }], "");
  const caps = sent.map((s) => s.body.max_tokens ?? s.body.max_completion_tokens);
  // Each sends its own cap from STAGES.
  assert.deepEqual(caps, [STAGES.rewrite.cap, STAGES.grade.cap, STAGES.judge.cap]);
});

test("an answer whose every sentence fails a code check asks no model", async () => {
  sent.length = 0;
  const answer = { outcome: "answered" as const, sentences: [{ text: "Start at 20 mg.", kind: "fact" as const, evidence: [] }] };
  assert.deepEqual(await verify(answer, [], { today: "2026-11-27", country: "US", given: new Set(), asked: "" }, judgeWithModel()), [{ sentence: 0, ok: false, reason: "not_in_source" }]);
  assert.equal(sent.length, 0);
});
