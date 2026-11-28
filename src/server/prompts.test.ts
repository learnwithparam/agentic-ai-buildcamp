import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadAllCases } from "../../scripts/hcp-cases";
import { EXTRACT_PROMPT } from "./safety/extract";
import { DETECT_PROMPT } from "./safety/detect";
import { DESK_PROMPT } from "./desk-prompt";
import { GRADER_PROMPT } from "./rag/grade";
import { FINDER_PROMPT } from "./phi.model";
import { INTAKE_PROMPT } from "./tiers";
import { JUDGE_PROMPT } from "./verifier";
import { RESEARCH_PROMPT } from "./research";
import { intakeFactsSchema } from "./agents";

// No prompt quotes a test (docs/adr/0001-desk-agents.md): a prompt line written from a failed case
// passes that case and nothing like it, and the measure no longer says how the desk does on new
// questions. A run of six words from any question or message the measures read is a quote.
const RUN = 6;
const words = (text: string) => text.toLowerCase().match(/[a-z0-9]+(?:'[a-z]+)?/g) ?? [];
// A quote runs inside one clause: words either side of a comma or a full stop are not one phrase.
const runsOf = (text: string) =>
  text.split(/[.,;:!?()"\n]+/).flatMap((clause) => {
    const w = words(clause);
    return w.slice(0, Math.max(0, w.length - RUN + 1)).map((_, i) => w.slice(i, i + RUN).join(" "));
  });
const jsonl = (file: string, field: string) =>
  readFileSync(new URL(`../../data/hcp/${file}`, import.meta.url), "utf8").split("\n").filter(Boolean).map((line) => String(JSON.parse(line)[field]));

// The words every medical question uses ("what is the dose of") are not a quote of one test.
const tested = [
  ...loadAllCases().flatMap((item) => item.input.messages.filter((m) => m.role === "user").map((m) => m.content)),
  ...jsonl("safety/ae-reports.jsonl", "message"),
  ...jsonl("safety/phi-notes.jsonl", "text"),
  ...jsonl("gold/retrieval.jsonl", "query"),
  ...jsonl("gold/claims.jsonl", "claim")
];
const counts = new Map<string, number>();
for (const text of tested) for (const run of new Set(runsOf(text))) counts.set(run, (counts.get(run) ?? 0) + 1);
const quoted = new Set([...counts].filter(([, n]) => n < 3).map(([run]) => run));

const intake = JSON.stringify(intakeFactsSchema(["A", "B"]).toJSONSchema?.() ?? intakeFactsSchema(["A", "B"]).shape);
const PROMPTS = { DETECT_PROMPT, EXTRACT_PROMPT, DESK_PROMPT, GRADER_PROMPT, FINDER_PROMPT, INTAKE_PROMPT, JUDGE_PROMPT, RESEARCH_PROMPT, intake };

test("no prompt quotes a question or message the measures test", () => {
  for (const [name, prompt] of Object.entries(PROMPTS)) {
    const hits = [...new Set(runsOf(prompt))].filter((run) => quoted.has(run));
    assert.deepEqual(hits, [], `${name} quotes a test`);
  }
});
