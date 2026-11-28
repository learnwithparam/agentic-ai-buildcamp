import assert from "node:assert/strict";
import { test } from "node:test";
import type { AiMessage, ChatMessage } from "../shared/messages";
import { LABEL_SECTIONS } from "./labels";
import { evidencePack, FINISH_RESEARCH, readResearchReply, RESEARCH_PROMPT, RESEARCH_TOOLS } from "./research";
import { TENANTS } from "./users";

// The Research agent's contract, with no model call: how one step is read, and the EvidencePack
// code builds from the tool results.

const section = LABEL_SECTIONS.find((each) => each.status === "active")!;
const tool = (name: string, content: unknown, id = name): ChatMessage => ({ id: `tool-${id}`, type: "tool", tool_call_id: id, name, content: JSON.stringify(content), status: "success" });
const reply = (calls: Array<{ name: string; args?: Record<string, unknown> }>, text = ""): AiMessage => ({
  id: "r",
  type: "ai",
  content: [{ type: "reasoning", reasoning: "thinking" }, ...(text ? [{ type: "text" as const, text }] : [])],
  tool_calls: calls.map((call, index) => ({ id: `c${index}`, name: call.name, args: call.args ?? {} }))
});

test("a step that only calls finish_research ends the research and keeps what is missing", () => {
  const step = readResearchReply(reply([{ name: FINISH_RESEARCH, args: { missing: ["the dose for dialysis"] } }]));
  assert.equal(step.finished, true);
  assert.equal(step.message, undefined, "finish_research is never kept as a call waiting for a result");
  assert.deepEqual(step.missing, ["the dose for dialysis"]);
});

test("a step that also asks for lookups runs them first, and its text never becomes an answer", () => {
  const step = readResearchReply(reply([{ name: "search_labels", args: { query: "q" } }, { name: FINISH_RESEARCH, args: { missing: [] } }], "The dose is 5mg."));
  assert.equal(step.finished, false);
  assert.deepEqual(step.message?.tool_calls.map((call) => call.name), ["search_labels"]);
  assert.deepEqual(step.message?.content, [{ type: "reasoning", reasoning: "thinking" }]);
});

test("the pack holds each section found, with its country and date from the label library, and the later result wins", () => {
  const found = { doc_id: section.docId, section: section.section, status: section.status, text: section.text };
  const pack = evidencePack(
    [
      tool("search_labels", { results: [found, { doc_id: "no-such-doc", section: "1.1", status: "active", text: "made up" }] }, "a"),
      tool("read_section", { ok: true, found: true, ...found, text: "the whole section" }, "b"),
      tool("find_label_text", { matches: [found] }, "c")
    ],
    "2026-11-23"
  );
  assert.deepEqual(pack, [
    { doc_id: section.docId, section: section.section, text: "the whole section", status: section.status, country: section.country, effective_date: section.effectiveDate, source_tool: "read_section" }
  ]);
});

test("a label version is evidence in the same shape as a section", () => {
  const pack = evidencePack([tool("label_versions", { versions: [{ doc_id: section.docId, status: "active", effective_date: section.effectiveDate, reason: "the version in force" }] })], "2026-11-23");
  assert.equal(pack.length, 1);
  assert.equal(pack[0]!.section, "version");
  assert.equal(pack[0]!.effective_date, section.effectiveDate);
  assert.ok(pack[0]!.text.includes(`takes effect on ${section.effectiveDate}.`), pack[0]!.text);
});

test("the research prompt names no medicine, and finish_research is one of its tools", () => {
  for (const medicine of Object.values(TENANTS).flatMap((tenant) => tenant.medicines)) assert.ok(!RESEARCH_PROMPT.toLowerCase().includes(medicine.toLowerCase()), medicine);
  assert.ok(RESEARCH_TOOLS.some((each) => each.type === "function" && each.function.name === FINISH_RESEARCH));
});
