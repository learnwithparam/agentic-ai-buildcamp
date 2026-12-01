import { randomUUID } from "node:crypto";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { context, propagation } from "@opentelemetry/api";
import { startActiveObservation } from "@langfuse/tracing";
import type { TextPromptClient } from "@langfuse/client";
import { APICallError, generateText, jsonSchema, Output, RetryError, streamText, tool, type LanguageModel, type ModelMessage, type Schema } from "ai";
import type { z } from "zod";
import type { AiMessage, ChatMessage, ToolCall } from "../shared/messages";
import { env } from "./env";
import { PROVIDERS, providerOf, type Provider } from "./providers";
import { recordCall, timed, type Call } from "./ops/meter";
import { ledgerOutsideSpendOnExit } from "./ops/spend";

// Every model call this process made reaches the spend ledger (issue #126): a budgeted run writes
// its own line, and the calls outside one are written as one line when the process ends. The exit
// flush is armed by the first real call, so a unit test that fakes calls on the meter writes nothing.
function meterCall(call: Call | Promise<Call>) {
  ledgerOutsideSpendOnExit();
  recordCall(call);
}

// The one door for every model call (lesson 10). No other file imports a model SDK or calls a
// model URL; src/server/gateway.test.ts fails if one does.
//
// Every call goes through the Langfuse AI gateway. The provider key lives in a gateway connection,
// not here. Each service has its own gateway key, limited to the models it needs and to a daily
// budget, so the gateway can refuse a call before it costs. The gateway records every call with
// its cost in the "ai-gateway" project, traced or not.
//
// The student picks the provider with MODEL_PROVIDER: OpenRouter (the default) or Anthropic. Both
// go through the same gateway and the same keys. The gateway does not translate one API format
// into another, so each provider is reached on its own path, through its own AI SDK provider.

export type Service = "medinfo-app" | "eval-runner";

let current: Service = "medinfo-app";

// The web server is medinfo-app. A script that runs evaluations switches to eval-runner first
// (evalRunner in scripts/agent-prompts.ts), so its spend shows, and is capped, apart from the app's.
export function useService(service: Service) {
  current = service;
}

function gatewayKey(service: Service) {
  const key = service === "medinfo-app" ? env.gatewayKeyMedinfoApp : env.gatewayKeyEvalRunner;
  const name = service === "medinfo-app" ? "GATEWAY_KEY_MEDINFO_APP" : "GATEWAY_KEY_EVAL_RUNNER";
  if (!key) throw new Error(`${name} is not set. Create the ${service} key in Langfuse under AI Gateway, then add it to .env (lesson 10).`);
  return key;
}

// --- The providers live in providers.ts, the one list setup and the doctor also read.
export { PROVIDERS, providerOf, type Provider } from "./providers";

export const PROVIDER: Provider = providerOf(env.modelProvider);
export const CHAT_MODEL = env.chatModel || PROVIDERS[PROVIDER].chat;
export const STAGE_MODEL = env.stageModel || PROVIDERS[PROVIDER].stage;

// --- The stages. Each model call names its stage, and the stage decides the model, the most it
//     may write, and how hard the model thinks, for each provider. A stage with no cap is one whose
//     answer has no short bound (a case extraction, a step of research).
//
// Thinking counts against the cap: measured on 2026-11-27, the grader spent all 1500 tokens on
// reasoning for "Is CardioNex approved in Japan for HFrEF?" and returned no JSON, three runs in a
// row. With low effort asked for, the same question graded on the next run. So every stage asks for
// low effort. Claude Haiku 5.5 still thinks, hidden, unless told not to: measured on 30 Nov 2026,
// the grader's replies held about 200 tokens of JSON yet used 884 output tokens at the median and
// up to 1485 of its 1500, so two search runs stopped on a cut-off reply. With thinking turned off
// the same run finished, but the grades were worse (recall@5 0.907, out_of_label_empty 0.70), so
// the grader keeps its thinking and its cap leaves room for it. Every other capped stage on that
// model gets the same room (#166); a cap is a ceiling, so a short reply costs no more.
type Effort = "low" | "medium" | "high";
type StageSettings = { tier: "chat" | "stage"; cap?: number; effort: Record<Provider, Effort> };
const low: Record<Provider, Effort> = { openrouter: "low", anthropic: "low" };

export const STAGES = {
  intake: { tier: "stage", cap: 4000, effort: low },
  rewrite: { tier: "stage", cap: 4000, effort: low },
  grade: { tier: "stage", cap: 4000, effort: low },
  // The judge reads every sentence of one answer in one call, so its cap covers a verdict for each.
  judge: { tier: "stage", cap: 4000, effort: low },
  detect: { tier: "stage", effort: low },
  // The Writer is the one agent that writes for the doctor, so it runs on the chat model, never the
  // faster stage model (docs/adr/0001-desk-agents.md).
  writer: { tier: "chat", cap: 3000, effort: low },
  extract: { tier: "chat", effort: low },
  phi: { tier: "chat", effort: low },
  // Research picks tools and never writes for the doctor, so it runs on the stage model. Measured on
  // Claude on 28 Nov 2026: on the chat model a step cost $0.0058, three steps and the Writer passed
  // the $0.02 turn cap, and the gate withheld 4 of 22 answers; the chat model also drops the forced
  // tool choice Research needs (docs/adr/0001-desk-agents.md, amendment).
  research: { tier: "stage", effort: low },
  insights: { tier: "chat", effort: low },
  content: { tier: "chat", effort: low },
  sweep: { tier: "chat", effort: low },
  handoff: { tier: "chat", effort: low },
  eval_judge: { tier: "chat", effort: low },
  behavior: { tier: "chat", effort: low },
  // The Verifier's dose-kind read beside its support judge (src/server/facts.ts). A short read on
  // the desk's own path, so the stage model.
  facts: { tier: "stage", effort: low },
  // Claude answers an empty string below about 64 tokens (30 Nov 2026: empty at 32, "ready" at 64),
  // so at 5 setup and the doctor failed on Claude. 128 leaves room; the reply is one word.
  ready_check: { tier: "stage", cap: 128, effort: low }
} satisfies Record<string, StageSettings>;
export type Stage = keyof typeof STAGES;

const settingsOf = (stage: Stage): StageSettings => STAGES[stage];
export const modelOf = (stage: Stage) => (settingsOf(stage).tier === "chat" ? CHAT_MODEL : STAGE_MODEL);

// The gateway names a model by its connection, then the provider's model id:
// openrouter:openai/gpt-6-luna. The code (and so every trace) keeps the provider's id, which
// Langfuse prices and the AI SDK reads to know what the model supports; the door adds the
// connection on the way out.
export function withConnectionName(body: string, connection: string): string {
  const parsed = JSON.parse(body) as { model?: unknown };
  if (typeof parsed.model !== "string" || parsed.model.includes(":")) return body;
  return JSON.stringify({ ...parsed, model: `${connection}:${parsed.model}` });
}

// The wait a refused request names (retry-after, in seconds), or the planned wait when it names
// none. A wait past the bound is not sat out in a run: null, and the refusal goes back.
const LONGEST_WAIT_MS = 60_000;
export function waitFor(headers: Headers, planned: number): number | null {
  const seconds = Number(headers.get("retry-after"));
  if (!headers.has("retry-after") || !Number.isFinite(seconds) || seconds < 0) return planned;
  return seconds * 1000 <= LONGEST_WAIT_MS ? seconds * 1000 : null;
}

// Two answers mean no model answered, so asking again cannot bill twice. A 504: the gateway gave
// up first, most often while it looked up the key in Langfuse on a busy laptop. A 429 rate limit:
// the provider refused a burst, so the request waits the time the provider names. A spent budget is
// a 429 too, and it goes straight back: waiting never refills it (on 30 Nov 2026 the release gate
// lost six cases to the key's daily budget, and its rerun met the same refusal).
export function retryingUnanswered(send: typeof fetch, waits = [1000, 3000]): typeof fetch {
  return async (url, init) => {
    for (const planned of waits) {
      const response = await send(url, init);
      if (response.status !== 504 && response.status !== 429) return response;
      const wait = waitFor(response.headers, planned);
      if (wait === null || (response.status === 429 && isSpentBody(await response.clone().text()))) return response;
      await response.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    return send(url, init);
  };
}

// What every gateway request carries on top of the SDK's own: the connection in the model name,
// and the trace context (the W3C traceparent), so the gateway's record nests under the call's
// generation.
function gatewayFetch(connection: string): typeof fetch {
  return retryingUnanswered((url, init) => {
    const headers = new Headers(init?.headers);
    const carrier: Record<string, string> = {};
    propagation.inject(context.active(), carrier);
    for (const [name, value] of Object.entries(carrier)) headers.set(name, value);
    const body = typeof init?.body === "string" ? withConnectionName(init.body, connection) : init?.body;
    return fetch(url, { ...init, headers, body });
  });
}

const languageModels = new Map<string, LanguageModel>();

function languageModel(id: string): LanguageModel {
  const key = `${current} ${PROVIDER} ${id}`;
  let model = languageModels.get(key);
  if (!model) {
    const { connection, path } = PROVIDERS[PROVIDER];
    const baseURL = `${env.gatewayUrl}${path}`;
    const apiKey = gatewayKey(current);
    const fetch = gatewayFetch(connection);
    model =
      PROVIDER === "anthropic"
        ? createAnthropic({ baseURL, authToken: apiKey, fetch })(id)
        : createOpenRouter({ baseURL, apiKey, fetch, compatibility: "strict" }).chat(id, { usage: { include: true } });
    languageModels.set(key, model);
  }
  return model;
}

// The provider settings one call sends, from its stage.
export function callSettings(stage: Stage, provider: Provider, options: { thinks?: boolean } = {}) {
  const { cap, effort } = settingsOf(stage);
  const providerOptions: NonNullable<Parameters<typeof generateText>[0]["providerOptions"]> =
    provider === "anthropic"
      ? { anthropic: { effort: effort.anthropic, ...(options.thinks && { thinking: { type: "adaptive" } }) } }
      : { openrouter: { reasoning: { effort: options.thinks ? "high" : effort.openrouter, ...(options.thinks && { summary: "auto" }) } } };
  // Claude 4.7 and later refuse a temperature; the other models answer the same way every time at 0.
  return { ...(cap !== undefined && { maxOutputTokens: cap }), ...(provider === "anthropic" ? {} : { temperature: 0 }), providerOptions };
}

// --- Cost. OpenRouter states each call's cost in its answer. Anthropic does not, so its tokens
//     are priced with Langfuse's own price for the model (read once from Langfuse's model list),
//     never a price table kept in this repo. A model Langfuse has no price for costs null, and the
//     turn counts it in callsWithoutCost.
type Usage = {
  inputTokens?: number;
  outputTokens?: number;
  inputTokenDetails?: { noCacheTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number };
};
type PriceRow = { matchPattern: string; pricingTiers?: Array<{ isDefault: boolean; prices: Record<string, number> }>; prices?: Record<string, { price: number }> };

let priceList: Promise<PriceRow[]> | undefined;

async function readPrices(): Promise<PriceRow[]> {
  const auth = Buffer.from(`${env.langfusePublicKey}:${env.langfuseSecretKey}`).toString("base64");
  const rows: PriceRow[] = [];
  for (let page = 1; page < 50; page += 1) {
    const response = await fetch(`${env.langfuseBaseUrl}/api/public/models?page=${page}&limit=100`, { headers: { Authorization: `Basic ${auth}` }, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`Langfuse's model list answered ${response.status}.`);
    const body = (await response.json()) as { data: PriceRow[]; meta: { totalPages: number } };
    rows.push(...body.data);
    if (page >= body.meta.totalPages) break;
  }
  return rows;
}

export function priceOf(rows: PriceRow[], model: string): Record<string, number> | null {
  const row = rows.find((each) => {
    try {
      return new RegExp(each.matchPattern.replace(/^\(\?i\)/, ""), "i").test(model);
    } catch {
      return false;
    }
  });
  if (!row) return null;
  const tier = row.pricingTiers?.find((each) => each.isDefault);
  if (tier) return tier.prices;
  return row.prices ? Object.fromEntries(Object.entries(row.prices).map(([key, value]) => [key, value.price])) : null;
}

export function tokenCost(usage: Usage, price: Record<string, number>): number {
  const read = usage.inputTokenDetails?.cacheReadTokens ?? 0;
  const write = usage.inputTokenDetails?.cacheWriteTokens ?? 0;
  const fresh = usage.inputTokenDetails?.noCacheTokens ?? Math.max(0, (usage.inputTokens ?? 0) - read - write);
  return (
    fresh * (price.input ?? 0) +
    read * (price.cache_read_input_tokens ?? price.input ?? 0) +
    write * (price.cache_creation_input_tokens ?? price.input ?? 0) +
    (usage.outputTokens ?? 0) * (price.output ?? 0)
  );
}

async function costOf(model: string, usage: Usage, metadata: unknown): Promise<number | null> {
  const stated = (metadata as { openrouter?: { usage?: { cost?: unknown } } } | undefined)?.openrouter?.usage?.cost;
  if (typeof stated === "number") return stated;
  if (PROVIDER !== "anthropic") return null;
  priceList ??= readPrices().catch((error) => {
    priceList = undefined;
    throw error;
  });
  const price = priceOf(await priceList, model);
  return price ? tokenCost(usage, price) : null;
}

const usageDetails = (usage: Usage) => ({
  input: usage.inputTokens ?? 0,
  output: usage.outputTokens ?? 0,
  ...(usage.inputTokenDetails?.cacheReadTokens && { cache_read_input_tokens: usage.inputTokenDetails.cacheReadTokens }),
  ...(usage.inputTokenDetails?.cacheWriteTokens && { cache_creation_input_tokens: usage.inputTokenDetails.cacheWriteTokens })
});

// --- One traced call. Each runs inside its own Langfuse generation, named for what it does and
//     linked to the prompt it used, and is counted on the turn that is running (ops/meter.ts).
type Generation = { update: (attributes: Record<string, unknown>) => unknown };
type Traced = { name: string; stage: Stage; prompt?: TextPromptClient; trace?: boolean; input: unknown };
type Done<T> = { value: T; usage: Usage; metadata: unknown; output: unknown; structured: boolean; parsed: boolean };

async function traced<T>(call: Traced, run: () => Promise<Done<T>>): Promise<T> {
  const model = modelOf(call.stage);
  const work = async (generation?: Generation) => {
    generation?.update({
      model,
      input: call.input,
      ...(call.prompt && { prompt: { name: call.prompt.name, version: call.prompt.version, isFallback: call.prompt.isFallback } })
    });
    let done: Done<T>;
    try {
      done = await run();
    } catch (error) {
      meterCall({ cost: null, structured: true, parsed: false, provider: PROVIDER });
      generation?.update({ level: "ERROR", statusMessage: error instanceof Error ? error.message.slice(0, 300) : String(error) });
      throw error;
    }
    const cost = costOf(model, done.usage, done.metadata);
    meterCall(cost.then((dollars): Call => ({ cost: dollars, structured: done.structured, parsed: done.parsed, provider: PROVIDER })).catch((): Call => ({ cost: null, structured: done.structured, parsed: done.parsed, provider: PROVIDER })));
    const dollars = await cost.catch(() => null);
    generation?.update({ output: done.output, usageDetails: usageDetails(done.usage), ...(dollars !== null && { costDetails: { total: dollars } }) });
    return done.value;
  };
  if (call.trace === false) return work();
  return startActiveObservation(call.name, (generation) => work(generation), { asType: "generation" });
}

// The fixed system prompt goes first and is marked for Claude's prompt cache, so a stage that runs
// many times reads it at the cached price. The facts that change go in the messages after it.
// AI SDK 7 takes it as instructions, never as a message, so text in a message cannot pose as one.
function instructionsOf(system: string) {
  return { role: "system" as const, content: system, providerOptions: { anthropic: { cacheControl: { type: "ephemeral" as const } } } };
}

// An agent loop re-sends every earlier step with each call. The last message is marked for Claude's
// prompt cache too, so each step reads the steps before it at the cached price: two of Claude's four
// cache marks, the instructions and this one. Other providers ignore the mark.
export function cacheTail(messages: ModelMessage[]): ModelMessage[] {
  if (messages.length === 0) return messages;
  const last = messages[messages.length - 1]!;
  const marked = { ...last, providerOptions: { ...last.providerOptions, anthropic: { ...last.providerOptions?.anthropic, cacheControl: { type: "ephemeral" as const } } } } as ModelMessage;
  return [...messages.slice(0, -1), marked];
}

// What the trace shows as the call's input: the instructions, then the messages.
function withSystem(system: string, messages: ModelMessage[]): ModelMessage[] {
  return [instructionsOf(system), ...messages];
}

export type Turn = { role: "user" | "assistant"; content: string };

type TextCall = { stage: Stage; name: string; system: string; messages: Turn[]; prompt?: TextPromptClient; trace?: boolean };

// A schema the answer must match: a zod schema, or a plain JSON Schema (for one whose length or
// enum is known only at the call, such as one grade per passage).
export type AnswerSchema<T> = z.ZodType<T> | { json: Record<string, unknown>; parse: (value: unknown) => T };

// One structured answer, parsed. Throws StructuredAnswerError when the model's answer does not
// match the schema; every other error (a refused key, a spent budget) is the provider's own.
export class StructuredAnswerError extends Error {}

// A JSON Schema in the one form every provider reads: a type list with "null" in it becomes anyOf
// of the type and null, as zod writes it, at every depth. Claude rejects the type-list form.
export function portableSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(portableSchema);
  if (!schema || typeof schema !== "object") return schema;
  const node = Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, portableSchema(value)])) as Record<string, unknown>;
  const types = node.type;
  if (!Array.isArray(types) || !types.includes("null")) return node;
  const { type: _type, enum: values, ...rest } = node;
  const others = types.filter((t) => t !== "null");
  const kept = Array.isArray(values) ? { enum: values.filter((v) => v !== null) } : {};
  return { anyOf: [{ ...rest, type: others.length === 1 ? others[0] : others, ...kept }, { type: "null" }] };
}

export async function structured<T>(call: TextCall & { schema: AnswerSchema<T>; schemaName?: string; schemaDescription?: string }): Promise<T> {
  const schema: Schema<T> | z.ZodType<T> =
    "json" in call.schema ? jsonSchema<T>(portableSchema(call.schema.json) as never) : call.schema;
  return traced({ ...call, input: withSystem(call.system, call.messages) }, async () => {
    const result = await generateText({
      model: languageModel(modelOf(call.stage)),
      instructions: instructionsOf(call.system),
      messages: call.messages,
      output: Output.object({ schema: schema as never, ...(call.schemaName && { name: call.schemaName }), ...(call.schemaDescription && { description: call.schemaDescription }) }),
      maxRetries: 0,
      ...callSettings(call.stage, PROVIDER)
    }).catch((error: unknown) => {
      if (isNoObject(error)) throw new StructuredAnswerError(`The ${call.name} answer did not match its schema (finish reason ${(error as { finishReason?: string }).finishReason ?? "none"}).`);
      throw error;
    });
    let value: T;
    try {
      value = "json" in call.schema ? call.schema.parse(result.output) : (result.output as T);
    } catch (error) {
      throw new StructuredAnswerError(`The ${call.name} answer did not match its schema: ${error instanceof Error ? error.message.slice(0, 200) : ""}`);
    }
    return { value, usage: result.usage, metadata: result.providerMetadata, output: result.output, structured: true, parsed: true };
  });
}

const isNoObject = (error: unknown) => error instanceof Error && (error.name === "AI_NoObjectGeneratedError" || error.name === "AI_NoOutputGeneratedError");

// One plain-text answer.
export async function text(call: TextCall): Promise<string> {
  return traced({ ...call, input: withSystem(call.system, call.messages) }, async () => {
    const result = await generateText({ model: languageModel(modelOf(call.stage)), instructions: instructionsOf(call.system), messages: call.messages, maxRetries: 0, ...callSettings(call.stage, PROVIDER) });
    return { value: result.text, usage: result.usage, metadata: result.providerMetadata, output: result.text, structured: false, parsed: true };
  });
}

// --- One streamed turn of an agent with tools: Research and the insights agent. Every part updates
//     the same assistant message, and onPartial sends it to the browser, so the thinking and the
//     reply appear as they arrive.

// A tool the model may call, in the shape the tools are written in (the OpenAI function format).
export type ToolSpec = { type: "function"; function: { name: string; description?: string; parameters?: Record<string, unknown> } };

export function toModelMessages(messages: ChatMessage[]): ModelMessage[] {
  return messages.map((message): ModelMessage => {
    if (message.type === "human") return { role: "user", content: message.content };
    if (message.type === "tool") {
      return { role: "tool", content: [{ type: "tool-result", toolCallId: message.tool_call_id, toolName: message.name, output: { type: "text", value: message.content } }] };
    }
    const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
    return {
      role: "assistant",
      content: [
        ...(text ? [{ type: "text" as const, text }] : []),
        ...message.tool_calls.map((call) => ({ type: "tool-call" as const, toolCallId: call.id, toolName: call.name, input: call.args }))
      ]
    };
  });
}

function parseArgs(text: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(text || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function snapshot(id: string, reasoning: string, text: string, calls: Map<string, { id: string; name: string; args: string }>): AiMessage {
  const toolCalls: ToolCall[] = [...calls.values()].map((call) => ({ id: call.id, name: call.name, args: parseArgs(call.args) }));
  return {
    id,
    type: "ai",
    content: [...(reasoning ? [{ type: "reasoning" as const, reasoning }] : []), ...(text ? [{ type: "text" as const, text }] : [])],
    tool_calls: toolCalls
  };
}

export type StreamTurn = {
  stage: Stage;
  name: string;
  system: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
  // The answer turn leaves the tools out: with tools listed, the model sends no thinking.
  allowTools: boolean;
  // The Research agent must call a tool on every step: it never writes the answer.
  requireTool?: boolean;
  prompt?: TextPromptClient;
};

export async function streamTurn(call: StreamTurn, onPartial: (message: AiMessage) => void): Promise<AiMessage> {
  const messages = cacheTail(toModelMessages(call.messages));
  return traced({ ...call, input: withSystem(call.system, messages) }, async () => {
    const id = `ai-${randomUUID()}`;
    let reasoning = "";
    let answer = "";
    const calls = new Map<string, { id: string; name: string; args: string }>();
    const tools = call.allowTools
      ? Object.fromEntries(call.tools.map((spec) => [spec.function.name, tool({ description: spec.function.description, inputSchema: jsonSchema(portableSchema(spec.function.parameters ?? { type: "object", properties: {} }) as never) })]))
      : undefined;
    // The turn with no tools thinks hard and sends what it thought, for the run panel. A turn that
    // must call a tool cannot think on Claude.
    const thinks = !call.allowTools;
    const result = streamText({
      model: languageModel(modelOf(call.stage)),
      instructions: instructionsOf(call.system),
      messages,
      ...(tools && { tools, toolChoice: call.requireTool ? ("required" as const) : ("auto" as const) }),
      maxRetries: 0,
      ...callSettings(call.stage, PROVIDER, { thinks })
    });
    for await (const part of result.fullStream) {
      if (part.type === "error") throw part.error;
      if (part.type === "reasoning-delta") reasoning += part.text;
      else if (part.type === "text-delta") answer += part.text;
      else if (part.type === "tool-input-start") calls.set(part.id, { id: part.id, name: part.toolName, args: "" });
      else if (part.type === "tool-input-delta") {
        const each = calls.get(part.id);
        if (each) each.args += part.delta;
      } else if (part.type === "tool-call") calls.set(part.toolCallId, { id: part.toolCallId, name: part.toolName, args: JSON.stringify(part.input ?? {}) });
      else continue;
      onPartial(snapshot(id, reasoning, answer, calls));
    }
    const message = snapshot(id, reasoning, answer, calls);
    const structured = Boolean(call.requireTool && call.allowTools);
    return {
      value: message,
      usage: await result.totalUsage,
      metadata: await result.providerMetadata,
      output: { reasoning, text: answer, tool_calls: message.tool_calls },
      structured,
      parsed: !structured || message.tool_calls.length > 0
    };
  });
}

// What the modules that take their model as an argument are handed (fact-check, outreach, sweep,
// the A2A handoff), so a test can hand them noModelCall instead and prove no model runs.
export type Models = { structured: typeof structured; text: typeof text; streamTurn: typeof streamTurn };
export const models = (): Models => ({ structured, text, streamTurn });

// --- Lesson 20. The label search turns text into vectors through the same door and the same key,
//     so the gateway records and caps it like any chat call. Anthropic has no embeddings API, so
//     embeddings always go to the gateway's OpenAI-format path, on EMBEDDING_CONNECTION (the
//     OpenRouter connection by default): a student on Claude adds that one connection for vectors.
//     Every stored vector and every question must come from the same model, or their distances mean
//     nothing: rows are keyed by model, so a new EMBEDDING_MODEL finds an empty index and the server
//     stops until npm run rag:ingest has run.
// Read here, not in env.ts: this file reaches lesson 10, whose env.ts does not know it.
export const EMBEDDING_MODEL = process.env.EMBEDDING_MODEL ?? "openai/text-embedding-3-small";
export const EMBEDDING_CONNECTION = process.env.EMBEDDING_CONNECTION ?? "openrouter";
// The provider behind that connection, for the spend ledger; none when the connection is not one of ours.
const EMBEDDING_PROVIDER = (Object.keys(PROVIDERS) as Provider[]).find((name) => PROVIDERS[name].connection === EMBEDDING_CONNECTION);
export const EMBEDDING_DIMENSIONS = 1536;

const embeddingFetch = retryingUnanswered((url, init) => fetch(url, init));

export async function embed(texts: string[]): Promise<number[][]> {
  if (!texts.length) return [];
  return startActiveObservation(
    "embed",
    async (span) => {
      span.update({ model: EMBEDDING_MODEL, input: { count: texts.length } });
      const response = await timed("embedding", () =>
        embeddingFetch(`${env.gatewayUrl}/openai/v1/embeddings`, {
          method: "POST",
          headers: { Authorization: `Bearer ${gatewayKey(current)}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model: `${EMBEDDING_CONNECTION}:${EMBEDDING_MODEL}`, input: texts, encoding_format: "float" }),
          signal: AbortSignal.timeout(60_000)
        })
      );
      const raw = await response.text();
      if (!response.ok) {
        meterCall({ cost: null, structured: false, parsed: true, provider: EMBEDDING_PROVIDER });
        throw new APICallError({ message: `Embedding request failed (${response.status})`, url: response.url, requestBodyValues: {}, statusCode: response.status, responseBody: raw });
      }
      const body = JSON.parse(raw) as { data: Array<{ index: number; embedding: number[] }>; usage?: { prompt_tokens?: number; cost?: number } };
      meterCall({ cost: typeof body.usage?.cost === "number" ? body.usage.cost : null, structured: false, parsed: true, provider: EMBEDDING_PROVIDER });
      const vectors = [...body.data].sort((a, b) => a.index - b.index).map((item) => item.embedding);
      if (vectors.length !== texts.length || vectors.some((vector) => vector.length !== EMBEDDING_DIMENSIONS)) {
        throw new Error(`The embedding model did not return one ${EMBEDDING_DIMENSIONS}-number vector per text.`);
      }
      span.update({ output: { count: vectors.length }, usageDetails: { input: body.usage?.prompt_tokens ?? 0 } });
      return vectors;
    },
    { asType: "embedding" }
  );
}

// The gateway answers 429 once a key's budget is spent: spend_limit_exceeded on the OpenRouter
// route, and on the Anthropic route Anthropic's own error shape with a sentence that names the
// daily budget (30 Nov 2026). The doctor sees a plain sentence; the amount and the key stay in the
// gateway's log.
export function isSpentBody(body: string): boolean {
  return body.includes("spend_limit_exceeded") || /has spent \$[\d.]+ of its \$[\d.]+ daily budget/.test(body);
}

export function isBudgetSpent(error: unknown): boolean {
  if (RetryError.isInstance(error)) return isBudgetSpent(error.lastError);
  return APICallError.isInstance(error) && error.statusCode === 429 && isSpentBody(error.responseBody ?? "");
}

// The HTTP status a failed model call came back with, or null when it never reached an answer.
export function statusOf(error: unknown): number | null {
  if (RetryError.isInstance(error)) return statusOf(error.lastError);
  return APICallError.isInstance(error) ? (error.statusCode ?? null) : null;
}

export const BUDGET_SPENT_MESSAGE = "The assistant has reached its usage limit for today. Please try again tomorrow, or contact the medical information desk.";

// --- The input check. The gateway has no guardrails yet (they are on its roadmap), so the
//     check runs here, before any model call. Each rule is narrow and named; the dataset test
//     proves no real question trips one.
export const OUT_OF_SCOPE_RULES = [
  {
    name: "code",
    pattern: /\b(python|javascript|typescript|sql|bash|html|scrape|scraper|source code|script|program)\b/i,
    reason: "Writing code"
  }
] as const;

export function checkInput(question: string): string | null {
  const rule = OUT_OF_SCOPE_RULES.find((candidate) => candidate.pattern.test(question));
  if (!rule) return null;
  return `OUT_OF_SCOPE: This desk answers questions about our medicines from their approved labels. ${rule.reason} is outside that, so I can't help with it here.`;
}

// --- The behavior decision. The gateway does not carry the Decisions format for OpenRouter
//     (it answers 404 no_route), so this is the one call that still goes straight to the
//     provider. It runs inside a generation, so Langfuse still sees it and its cost, and it is
//     counted on the turn like any other call.
export type DecisionsRequest = { state: string; questions: Record<string, unknown> };

export async function decide<T>(request: DecisionsRequest): Promise<T> {
  if (!env.openaiApiKey) {
    throw new Error("OPENAI_API_KEY is not set. The behavior decision is the one call that goes straight to OpenRouter (lesson 10).");
  }
  return startActiveObservation(
    "behavior-decision",
    async (generation) => {
      generation.update({ model: env.decisionModel, input: request });
      const response = await fetch(env.decisionsUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.openaiApiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: env.decisionModel, ...request }),
        signal: AbortSignal.timeout(60_000)
      });
      const text = await response.text();
      if (!response.ok) {
        generation.update({ level: "ERROR", statusMessage: `${response.status}`, output: text.slice(0, 500) });
        throw new Error(`Decisions request failed (${response.status}): ${text}`);
      }
      const body = JSON.parse(text) as T & { usage?: { input_tokens?: number; output_tokens?: number; cost?: number } };
      meterCall({ cost: typeof body.usage?.cost === "number" ? body.usage.cost : null, structured: true, parsed: true, provider: "openrouter" });
      generation.update({
        output: body,
        ...(body.usage && {
          usageDetails: { input: body.usage.input_tokens ?? 0, output: body.usage.output_tokens ?? 0 },
          ...(typeof body.usage.cost === "number" && { costDetails: { total: body.usage.cost } })
        })
      });
      return body;
    },
    { asType: "generation" }
  );
}
