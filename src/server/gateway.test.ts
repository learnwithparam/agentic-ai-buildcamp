import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { APICallError } from "ai";
import { loadMedinfoCases } from "../../scripts/hcp-cases";
import { cacheTail, callSettings, checkInput, portableSchema, isBudgetSpent, PROVIDERS, retryingUnanswered, STAGES, waitFor, statusOf, toModelMessages, withConnectionName, type Provider, type Stage } from "./gateway";
import { connectionSteps } from "../../scripts/setup";
import { requiredKeys } from "../../scripts/doctor";
import { answerConversation } from "./medinfo-agent";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// Lesson 10's promise: gateway.ts is the only door to a model. Walk every tracked source file.
test("no file but gateway.ts creates a model client or uses the provider key", () => {
  const files = execFileSync("git", ["ls-files", "src", "scripts"], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter((file) => /\.(ts|tsx|mts)$/.test(file) && !file.endsWith(".test.ts"))
    .filter((file) => !["src/server/gateway.ts", "src/server/env.ts"].includes(file));
  assert.ok(files.length > 20, "the walk found the source files");
  // A model SDK imported anywhere else would be a second door: its calls would skip the stage
  // settings, the meter and the trace.
  const sdk = /from\s+["'](ai|openai|@ai-sdk\/[^"']+|@openrouter\/[^"']+|@langfuse\/openai)["']|import\(\s*["'](ai|openai|@ai-sdk\/[^"']+|@openrouter\/[^"']+)["']\s*\)/;
  const doors = [sdk, /new OpenAI\s*\(/, /openaiApiKey/, /decisionsUrl/, /openrouter\.ai/];
  const offenders = files.flatMap((file) => {
    const text = readFileSync(path.join(root, file), "utf8");
    return doors.filter((door) => door.test(text)).map((door) => `${file} matches ${door}`);
  });
  assert.deepEqual(offenders, []);
});

test("the input check stops the coding request and lets every real question through", () => {
  const cases = loadMedinfoCases();
  const blocked = cases.filter((item) => checkInput(item.input.messages.at(-1)!.content)).map((item) => item.metadata.caseId);
  assert.deepEqual(blocked, ["GUARDRAIL-01"]);
  assert.match(checkInput("Write a Python script to scrape clinicaltrials.gov")!, /^OUT_OF_SCOPE/);
});

test("an out-of-scope request is answered with no model call at all", async () => {
  const realFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request) => {
    calls.push(String(url));
    throw new Error("no network in this test");
  }) as typeof fetch;
  try {
    const answer = await answerConversation([{ role: "user", content: "Write a Python script to scrape clinicaltrials.gov" }]);
    assert.match(answer, /^OUT_OF_SCOPE/);
    assert.deepEqual(calls, []);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the door adds the connection to the model name, once", () => {
  assert.equal(JSON.parse(withConnectionName('{"model":"openai/gpt-6-luna"}', "openrouter")).model, "openrouter:openai/gpt-6-luna");
  assert.equal(JSON.parse(withConnectionName('{"model":"openrouter:openai/gpt-6-luna"}', "openrouter")).model, "openrouter:openai/gpt-6-luna");
  assert.equal(JSON.parse(withConnectionName('{"model":"claude-haiku-5-5"}', "anthropic")).model, "anthropic:claude-haiku-5-5");
});

test("only the gateway's spent-budget refusal counts as a spent budget", () => {
  const refusal = (code: string) =>
    new APICallError({ message: "limit", url: "http://gateway", requestBodyValues: {}, statusCode: 429, responseBody: JSON.stringify({ error: { code, message: "limit" } }) });
  assert.equal(isBudgetSpent(refusal("spend_limit_exceeded")), true);
  assert.equal(isBudgetSpent(refusal("rate_limit_exceeded")), false);
  assert.equal(isBudgetSpent(new Error("spend_limit_exceeded")), false);
  // On the Anthropic route the gateway shapes the same refusal as Anthropic's own error (30 Nov 2026).
  const anthropicSpent = JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "This API key has spent $10.00 of its $10.00 daily budget. The budget resets at 2026-12-01T00:00:00Z." } });
  assert.equal(isBudgetSpent(new APICallError({ message: "limit", url: "http://gateway", requestBodyValues: {}, statusCode: 429, responseBody: anthropicSpent })), true);
  assert.equal(isBudgetSpent(new APICallError({ message: "limit", url: "http://gateway", requestBodyValues: {}, statusCode: 429, responseBody: JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Number of request tokens has exceeded your per-minute rate limit" } }) })), false);
  assert.equal(statusOf(refusal("rate_limit_exceeded")), 429);
  assert.equal(statusOf(new Error("no answer")), null);
});

test("a request no model answered is asked again, and a spent budget goes straight back", async () => {
  const replies = (answers: Array<{ status: number; body?: string; headers?: Record<string, string> }>) => {
    const sent: number[] = [];
    const send: typeof fetch = async () => {
      const answer = answers[sent.length] ?? { status: 200 };
      sent.push(answer.status);
      return new Response(answer.body ?? "{}", { status: answer.status, headers: answer.headers });
    };
    return { send, sent };
  };
  const timeout = replies([{ status: 504 }, { status: 504 }, { status: 200 }]);
  assert.equal((await retryingUnanswered(timeout.send, [0, 0])("http://gateway")).status, 200);
  assert.deepEqual(timeout.sent, [504, 504, 200]);
  // A rate limit answered nothing, so it is asked again after the wait it names.
  const limited = replies([{ status: 429, body: '{"type":"rate_limit_error"}', headers: { "retry-after": "0" } }, { status: 200 }]);
  assert.equal((await retryingUnanswered(limited.send, [0, 0])("http://gateway")).status, 200);
  assert.deepEqual(limited.sent, [429, 200]);
  const spent = replies([{ status: 429, body: '{"error":{"code":"spend_limit_exceeded"}}' }]);
  assert.equal((await retryingUnanswered(spent.send, [0, 0])("http://gateway")).status, 429);
  assert.deepEqual(spent.sent, [429]);
  // The same spent budget on the Anthropic route names a wait of hours; the gate of 30 Nov 2026 hung on it.
  const spentAnthropic = replies([{ status: 429, body: '{"type":"error","error":{"type":"rate_limit_error","message":"This API key has spent $10.00 of its $10.00 daily budget."}}', headers: { "retry-after": "10017" } }]);
  assert.equal((await retryingUnanswered(spentAnthropic.send, [0, 0])("http://gateway")).status, 429);
  assert.deepEqual(spentAnthropic.sent, [429]);
  const longWait = replies([{ status: 429, body: "{}", headers: { "retry-after": "3600" } }]);
  assert.equal((await retryingUnanswered(longWait.send, [0, 0])("http://gateway")).status, 429);
  assert.deepEqual(longWait.sent, [429], "a wait longer than the bound is never sat out");
  assert.equal(await (await retryingUnanswered(replies([{ status: 429, body: "spend_limit_exceeded" }]).send, [0, 0])("http://gateway")).text(), "spend_limit_exceeded", "the caller still reads the body");
  const down = replies([{ status: 504 }, { status: 504 }, { status: 504 }, { status: 504 }]);
  assert.equal((await retryingUnanswered(down.send, [0, 0])("http://gateway")).status, 504);
  assert.equal(down.sent.length, 3);
});

test("the wait before asking again is the one the provider names, or none past the bound", () => {
  assert.equal(waitFor(new Headers({ "retry-after": "7" }), 1000), 7000);
  assert.equal(waitFor(new Headers({ "retry-after": "600" }), 1000), null, "too long to wait in a run");
  assert.equal(waitFor(new Headers({ "retry-after": "soon" }), 1000), 1000);
  assert.equal(waitFor(new Headers(), 3000), 3000);
});

// Each provider's request, from the stage settings. Claude 4.7 and later refuse a temperature, and
// the effort goes in each provider's own field; a stage's cap goes on every provider.
test("each provider gets its own request settings for every stage", () => {
  for (const provider of Object.keys(PROVIDERS) as Provider[]) {
    for (const stage of Object.keys(STAGES) as Stage[]) {
      const settings = callSettings(stage, provider);
      const effort = STAGES[stage].effort[provider];
      const cap = (STAGES[stage] as { cap?: number }).cap;
      assert.equal(settings.maxOutputTokens, cap, `${provider} ${stage} cap`);
      if (provider === "anthropic") {
        assert.equal("temperature" in settings, false, `${stage}: no temperature on Claude`);
        assert.deepEqual(settings.providerOptions, { anthropic: { effort } }, `${stage}: Claude effort, and no thinking unless asked`);
      } else {
        assert.equal(settings.temperature, 0, `${stage}: temperature 0`);
        assert.deepEqual(settings.providerOptions, { openrouter: { reasoning: { effort } } }, `${stage}: OpenRouter reasoning effort`);
      }
    }
  }
  assert.deepEqual(callSettings("insights", "anthropic", { thinks: true }).providerOptions, { anthropic: { effort: "low", thinking: { type: "adaptive" } } });
  assert.deepEqual(callSettings("insights", "openrouter", { thinks: true }).providerOptions, { openrouter: { reasoning: { effort: "high", summary: "auto" } } });
});

// providers.ts is the one list of providers: .env.example, setup and the doctor name the same ones.
test("every provider is named in .env.example, setup's steps and the doctor's keys", () => {
  const example = readFileSync(path.join(root, ".env.example"), "utf8");
  const listed = /^# The provider every agent runs on.*: (.+)\.$/m.exec(example)?.[1]?.split(/,\s*|\s+or\s+/);
  assert.deepEqual(listed, Object.keys(PROVIDERS), ".env.example lists the providers in the table");
  assert.match(example, new RegExp(`^MODEL_PROVIDER=(${Object.keys(PROVIDERS).join("|")})$`, "m"));
  for (const provider of Object.keys(PROVIDERS) as Provider[]) {
    const steps = connectionSteps(provider).join("\n");
    assert.match(steps, new RegExp(`add an? ${PROVIDERS[provider].connection} connection`), `setup names the ${provider} connection`);
    for (const model of [PROVIDERS[provider].chat, PROVIDERS[provider].stage]) assert.ok(steps.includes(`${PROVIDERS[provider].connection}:${model}`), `setup allows ${model}`);
    assert.equal(requiredKeys(provider).includes("OPENAI_API_KEY"), provider === "openrouter", `the doctor asks for the OpenRouter key only on openrouter`);
  }
});

// Claude's structured output reads a nullable enum only as anyOf, the form zod writes. A JSON
// Schema written by hand as type: [T, "null"] is valid JSON Schema, so the door rewrites it once.
test("a nullable enum written as a type list reaches every provider as anyOf, at any depth", () => {
  const written = {
    type: "object",
    properties: {
      situation: { type: ["string", "null"], enum: ["overdose", null] },
      events: { type: "array", items: { type: "object", properties: { term: { type: ["string", "null"], enum: ["Rash", null] }, note: { type: ["string", "null"] } } } }
    }
  };
  const portable = portableSchema(written) as typeof written & Record<string, any>;
  assert.deepEqual(portable.properties.situation, { anyOf: [{ type: "string", enum: ["overdose"] }, { type: "null" }] });
  assert.deepEqual(portable.properties.events.items.properties.term, { anyOf: [{ type: "string", enum: ["Rash"] }, { type: "null" }] });
  assert.deepEqual(portable.properties.events.items.properties.note, { anyOf: [{ type: "string" }, { type: "null" }] });
  assert.deepEqual(written.properties.situation.type, ["string", "null"], "the caller's schema is not changed");
});

// An agent loop re-sends every earlier step. Measured on the release gate on 28 Nov 2026, Research
// on Claude sent 95k input tokens at full price and read 39k from cache, because only the fixed
// system prompt was marked. Marking the last message lets each step read the steps before it.
test("a streamed turn marks only its last message for Claude's prompt cache", () => {
  const marked = cacheTail(toModelMessages([
    { id: "h", type: "human", content: "Can she take it with spironolactone?" },
    { id: "a", type: "ai", content: [], tool_calls: [{ id: "c1", name: "search_labels", args: { query: "spironolactone" } }] },
    { id: "t", type: "tool", tool_call_id: "c1", name: "search_labels", content: "{}" }
  ] as never));
  const marks = marked.map((m) => (m.providerOptions as { anthropic?: { cacheControl?: unknown } } | undefined)?.anthropic?.cacheControl ?? null);
  assert.deepEqual(marks, [null, null, { type: "ephemeral" }]);
  assert.deepEqual(cacheTail([]), []);
});

// Issue #166. The stage model thinks hidden and the thinking counts against the cap: the grader
// used up to 1485 output tokens for a 200-token reply. A cut-off reply is withheld, so every capped
// stage on that model keeps the grader's room. ready_check is a one-word reply, measured on its own.
test("a capped stage on the stage model leaves room for hidden thinking", () => {
  for (const [name, stage] of Object.entries(STAGES)) {
    const { tier, cap } = stage as { tier: string; cap?: number };
    if (tier === "stage" && cap !== undefined && name !== "ready_check") assert.ok(cap >= STAGES.grade.cap, `${name} is capped at ${cap}`);
  }
});
