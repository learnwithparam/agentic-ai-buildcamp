// Lesson 10, on the real models through the gateway (npm run check:live): every provider a student
// can pick answers the three kinds of call the desk makes, and each call is priced. The provider is
// read once, at import, so the file runs itself again once per provider, with MODEL_PROVIDER set.
// What each provider is sent is proven without a model in gateway.test.ts and gateway.anthropic.test.ts.
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { PROVIDERS } from "./providers";

const CHILD = process.env.GATEWAY_LIVE_PROVIDER;

if (!CHILD) {
  for (const provider of Object.keys(PROVIDERS)) {
    test(`${provider}: a structured answer, a streamed tool call and an embedding, each priced`, () => {
      execFileSync(process.execPath, ["--import", "tsx", "--test", fileURLToPath(import.meta.url)], {
        env: { ...process.env, MODEL_PROVIDER: provider, GATEWAY_LIVE_PROVIDER: provider },
        stdio: "inherit"
      });
    });
  }
} else {
  const { embed, structured, streamTurn, PROVIDER } = await import("./gateway");
  const { measureTurn } = await import("./ops/meter");
  const { evalRunner } = await import("../../scripts/agent-prompts");
  type Metrics = Parameters<Parameters<typeof measureTurn>[1]>[0];
  await evalRunner();

  // One call inside its own turn, so the meter reads that call alone.
  async function priced<T>(run: () => Promise<T>): Promise<{ value: T; metrics: Metrics }> {
    let metrics: Metrics | undefined;
    const value = await measureTurn(run, (read) => void (metrics = read));
    return { value, metrics: metrics! };
  }
  const assertPriced = (metrics: Metrics) => {
    assert.equal(metrics.calls, 1);
    assert.equal(metrics.callsWithoutCost, 0, "the call came back with no cost");
    assert.ok(metrics.costUsd > 0 && metrics.costUsd < 0.01, `cost ${metrics.costUsd}`);
  };

  test(`${CHILD}: the provider is the one asked for`, () => assert.equal(PROVIDER, CHILD));

  test(`${CHILD}: a structured answer matches its schema`, async () => {
    const { value, metrics } = await priced(() =>
      structured({
        stage: "intake",
        name: "smoke-structured",
        system: "You read a message to a medical information desk and say what it is about.",
        messages: [{ role: "user", content: "What is the usual adult dose of CardioNex?" }],
        schemaName: "topic",
        schema: z.object({ asks_for_a_dose: z.boolean(), medicine: z.string() })
      })
    );
    assert.equal(value.asks_for_a_dose, true);
    assert.match(value.medicine, /cardionex/i);
    assertPriced(metrics);
    assert.equal(metrics.structuredCalls, 1);
    assert.equal(metrics.parseFailures, 0);
  });

  test(`${CHILD}: a streamed turn that must call a tool calls it`, async () => {
    const search = { type: "function" as const, function: { name: "search_labels", description: "Search the medicine labels.", parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false } } };
    const { value, metrics } = await priced(() =>
      streamTurn(
        {
          stage: "research",
          name: "smoke-stream",
          system: "You find the label sections that answer a doctor's question. Always search first.",
          messages: [{ id: "q", type: "human", content: "What is the usual adult dose of CardioNex?" }],
          tools: [search],
          allowTools: true,
          requireTool: true
        },
        () => {}
      )
    );
    assert.equal(value.tool_calls.length > 0, true, "no tool call");
    assert.equal(value.tool_calls[0]!.name, "search_labels");
    assert.equal(typeof (value.tool_calls[0]!.args as { query?: unknown }).query, "string");
    assertPriced(metrics);
  });

  test(`${CHILD}: an embedding goes through the gateway`, async () => {
    const { value, metrics } = await priced(() => embed(["usual adult dose of CardioNex"]));
    assert.equal(value.length, 1);
    assert.ok(value[0]!.length > 100, `an embedding of ${value[0]!.length} numbers`);
    assertPriced(metrics);
  });
}
