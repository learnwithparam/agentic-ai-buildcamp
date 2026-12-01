import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";

// What the gateway sends on the wire when a student runs on Claude. No model runs here: the global
// fetch is the wire, and it answers with the bytes the gateway's /anthropic route would send. The
// provider is read once, at import, so this file sets it before it imports the gateway.
// The settings are read first: they override, and would otherwise undo the pin.
await import("./load-env");
process.env.MODEL_PROVIDER = "anthropic";
process.env.GATEWAY_KEY_EVAL_RUNNER = "test-key";
process.env.LANGFUSE_GATEWAY_URL = "http://gateway.test";

const { structured, text, useService, PROVIDER, STAGES } = await import("./gateway");
useService("eval-runner");

type Sent = { url: string; headers: Headers; body: Record<string, unknown> };
const sent: Sent[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const target = String(url);
  // Langfuse's model list, read once to price Claude's tokens: one priced model is enough.
  if (target.includes("/api/public/models")) return Response.json({ data: [], meta: { totalPages: 1 } });
  const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
  sent.push({ url: target, headers: new Headers(init?.headers), body });
  // A structured call asks for Claude's own structured output, so the answer is JSON text.
  const structuredAnswer = Boolean((body.output_config as { format?: unknown } | undefined)?.format);
  const content = [{ type: "text", text: structuredAnswer ? '{"tier":"answer"}' : "ready" }];
  return Response.json({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: String(body.model),
    content,
    stop_reason: "end_turn",
    usage: { input_tokens: 10, output_tokens: 2 }
  });
}) as typeof fetch;
test.after(() => void (globalThis.fetch = realFetch));

test("on anthropic, a call goes to the gateway's Anthropic route with the connection in the model name", async () => {
  assert.equal(PROVIDER, "anthropic");
  sent.length = 0;
  assert.equal(await text({ stage: "ready_check", name: "wire-test", system: "You check.", messages: [{ role: "user", content: "hi" }], trace: false }), "ready");
  const [call] = sent;
  assert.equal(call!.url, "http://gateway.test/anthropic/v1/messages");
  assert.equal(call!.body.model, "anthropic:claude-haiku-5-5");
  // The gateway key goes as a bearer token. Its value is never compared here, so a failure cannot print it.
  assert.equal(call!.headers.get("authorization")?.startsWith("Bearer "), true);
});

test("on anthropic, the system prompt is sent as the system block with a cache mark, and no temperature", async () => {
  sent.length = 0;
  const answer = await structured({
    stage: "intake",
    name: "wire-test",
    system: "You route.",
    messages: [{ role: "user", content: "CardioNex dose?" }],
    trace: false,
    schemaName: "facts",
    schema: z.object({ tier: z.string() })
  });
  assert.deepEqual(answer, { tier: "answer" });
  const { body } = sent[0]!;
  assert.deepEqual(body.system, [{ type: "text", text: "You route.", cache_control: { type: "ephemeral" } }]);
  assert.equal((body.messages as Array<{ role: string }>).every((m) => m.role !== "system"), true, "no system message among the messages");
  assert.equal("temperature" in body, false, "Claude 4.7 and later refuse a temperature");
  assert.equal(body.max_tokens, STAGES.intake.cap, "the intake stage's cap");
  const config = body.output_config as { effort?: string; format?: { type: string; schema: { required: string[] } } };
  assert.equal(config.effort, "low", "the stage's effort");
  assert.equal(config.format?.type, "json_schema", "the schema goes as Claude's structured output");
  assert.deepEqual(config.format?.schema.required, ["tier"]);
  assert.equal("thinking" in body, false, "a structured stage does not think");
});
