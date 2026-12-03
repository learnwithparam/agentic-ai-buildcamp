// The trace-to-hops mapping on the span shapes a real chat turn writes (the shapes of traces
// c0be2ae5 and f630aa7d, cut down to the fields the mapping reads).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { hopsOf, traceComplete, type Observation } from "./flows";

let clock = 0;
const at = () => new Date(Date.UTC(2026, 10, 23, 10, 0, 0, (clock += 100))).toISOString();
const span = (id: string, name: string, type: string, parent: string | null, input?: unknown, output?: unknown): Observation => {
  const startTime = at();
  return { id, name, type, parentObservationId: parent, startTime, endTime: at(), input: JSON.stringify(input), output: JSON.stringify(output) };
};
const turn = (question: string, reply: string) =>
  span("t", "hcp-medinfo-chat-turn", "AGENT", null, { messages: [{ type: "human", content: question }] }, { messages: [{ type: "human", content: question }, { type: "ai", content: [{ type: "text", text: reply }] }] });
const route = (tier: string) =>
  span("g", "route", "GENERATION", "r", {}, { tool_calls: [{ function: { name: "route", arguments: JSON.stringify({ tier, reason: `sorted as ${tier}` }) } }] });

test("a stopped question goes from the router straight to the reply, with no tool", () => {
  const flow = hopsOf([turn("Dose for a 9-year-old?", "OFF_LABEL_REFUSAL\n\nNot on the label."), span("r", "router", "CHAIN", "t", "Message to sort"), route("stop")]);
  assert.equal(flow.tier, "stop");
  assert.equal(flow.q, "Dose for a 9-year-old?");
  assert.deepEqual(flow.hops.map((h) => `${h.from}>${h.to}`), ["turn>router", "router>model", "router>reply"]);
  assert.equal(flow.hops[2].out, "OFF_LABEL_REFUSAL\nNot on the label.");
});

test("an answered question walks Research, each tool, the Writer, the citation check and the reply in order", () => {
  const flow = hopsOf([
    turn("Dose for eGFR 24?", "**5 mg** once daily [cardionex-uspi-v2, 2.2]"),
    span("r", "router", "CHAIN", "t", "Message to sort"),
    route("answer"),
    span("a1", "research", "SPAN", "t", { tools: ["search_labels", "read_section"] }),
    span("m1", "OpenAI.chat", "GENERATION", "a1", {}, { tool_calls: [{ function: { name: "search_labels", arguments: '{"query":"eGFR 24"}' } }] }),
    span("s", "search_labels", "TOOL", "x", { query: "eGFR 24" }, { ok: true, results: [{ doc_id: "cardionex-uspi-v2", section: "2.2", score: 0.7561 }] }),
    span("rd", "read_section", "TOOL", "x", { doc_id: "cardionex-uspi-v2", section: "2.2" }, { ok: true, found: true, title: "Dosing", status: "active", text: "long" }),
    span("a2", "writer", "SPAN", "t"),
    span("m2", "OpenAI.chat", "GENERATION", "a2", {}, "**5 mg** once daily [cardionex-uspi-v2, 2.2]"),
    span("c", "cite", "SPAN", "t", { sections: ["cardionex-uspi-v2 2.2"] }, { outcome: "passed" }),
  ]);
  assert.deepEqual(flow.hops.map((h) => `${h.from}>${h.to}`), [
    "turn>router", "router>model", "router>agent", "agent>model", "agent>search", "agent>read", "agent>model", "agent>cite", "cite>reply",
  ]);
  assert.equal(flow.hops[2].out, "The question and 2 tools: search_labels, read_section");
  assert.equal(flow.hops[4].out, "cardionex-uspi-v2 2.2  0.756");
  assert.equal(flow.hops[5].out, '{"found":true,"title":"Dosing","status":"active"}');
  assert.equal(flow.hops[6].out, "5 mg once daily [cardionex-uspi-v2, 2.2]");
  assert.ok(flow.hops.every((h) => typeof h.ms === "number" || h.ms === undefined));
});

// The finished desk (the shapes of trace 8405e570): no `route` call and no `cite` span. The router
// holds its own result, two agents run, and `verify` checks the sentences.
test("the finished desk walks the router's reads, Research, the search, the Writer and the Verifier", () => {
  const flow = hopsOf([
    turn("Pain dose?", "50mg twice daily [neurovex-uspi-v1, 2.1]."),
    span("r", "router", "CHAIN", "t", "Message to read", { route: { tier: "answer", reason: "a question the label answers" } }),
    span("i", "intake", "GENERATION", "r", [], { medicine: "NeuroVex" }),
    span("d", "safety-detect", "GENERATION", "r", [], { happened: false }),
    span("a1", "research", "AGENT", "t", { tools: ["search_labels", "approval_status"] }),
    span("m1", "research", "GENERATION", "a1", [], { text: "", tool_calls: [{ name: "search_labels", args: { query: "pain dose" } }] }),
    span("s", "search_labels", "TOOL", "x", { query: "pain dose" }, { ok: true, results: [{ doc_id: "neurovex-uspi-v1", section: "2.1", score: 3 }] }),
    span("a2", "approval_status", "TOOL", "x", { medicine: "NeuroVex" }, { ok: true, found: true }),
    span("w", "writer", "AGENT", "t", {}),
    span("m2", "writer", "GENERATION", "w", [], { outcome: "answered", sentences: [{ text: "50mg twice daily." }] }),
    span("v", "verify", "EVALUATOR", "t", { answer: { sentences: [{ text: "50mg twice daily." }] } }, { verdict: [{ sentence: 0, ok: true }], next: "shown" }),
  ]);
  assert.equal(flow.tier, "answer");
  assert.deepEqual(flow.hops.map((h) => `${h.from}>${h.to}`), [
    "turn>router", "router>model", "router>model", "router>agent", "agent>model", "agent>search", "agent>read", "agent>model", "agent>cite", "cite>reply",
  ]);
  assert.equal(flow.hops[4].out, 'search_labels {"query":"pain dose"}');
  assert.match(flow.hops[7].out!, /"sentences"/);
  assert.equal(flow.hops[8].call, "verify");
  assert.match(flow.hops[8].out!, /"next":"shown"/);
});

test("a trace that is not a chat turn is refused, not drawn as an empty path", () => {
  assert.throws(() => hopsOf([span("x", "experiment-item-run", "SPAN", null)]), /not one chat turn/);
});

// Each tag's app writes its own spans (tag 12 has no router, tag 20 no cite), so the capture waits
// for what every turn has: the root's reply, every span ended, and no new span since the last poll.
test("a trace is complete when the root has replied, every span has ended and none arrived since the last poll", () => {
  const root = turn("dose?", "Take 5 mg.");
  const tool = span("s", "tools", "TOOL", "t", { q: "dose" }, { found: 1 });
  assert.equal(traceComplete([root, tool], 2), true, "an older tag's spans, stable across a poll");
  assert.equal(traceComplete([root, tool], 1), false, "a span arrived since the last poll");
  assert.equal(traceComplete([{ ...root, output: undefined }, tool], 2), false, "the root has no reply yet");
  assert.equal(traceComplete([root, { ...tool, endTime: null }], 2), false, "a span is still running");
  assert.equal(traceComplete([], 0), false, "no spans indexed yet");
});

// Only the finished desk returns a score. On 3 Dec 2026 the walk captured the checkpoint apps with
// this mapping, and the canvas showed "NaN" beside every section they found.
test("a search result with no score shows the section alone", () => {
  const flow = hopsOf([
    turn("Pain dose?", "50mg"), span("r", "router", "CHAIN", "t", "Message to sort"), route("answer"), span("a1", "research", "SPAN", "t", { tools: ["search_labels"] }),
    span("s", "search_labels", "TOOL", "x", { query: "pain dose" }, { ok: true, results: [{ doc_id: "neurovex-uspi-v1", section: "2.1" }] }),
  ]);
  assert.equal(flow.hops.find((h) => h.to === "search")?.out, "neurovex-uspi-v1 2.1");
});

test("no captured example shows a value the app did not return", () => {
  const folder = path.resolve(import.meta.dirname, "../docs/flows");
  const files = (readdirSync(folder, { recursive: true }) as string[]).filter((file) => file.endsWith(".json"));
  assert.ok(files.length > 0);
  const broken = files.filter((file) => /\bNaN\b|\bundefined\b|\[object Object\]/.test(readFileSync(path.join(folder, file), "utf8")));
  assert.deepEqual(broken, []);
});
