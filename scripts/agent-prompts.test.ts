import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { agentPrompts, measureLabel, pinDrift, promptFiles } from "./agent-prompts";

// Every agent's prompt lives in Langfuse under its own name (src/server/prompt-store.ts). These
// walk the code, so a new agent whose prompt is only a constant, or a measure that runs a prompt it
// did not pin, fails here with no model call.
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const sources = (dir: string) =>
  readdirSync(path.join(root, dir), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .map((file) => path.join(dir, file));

// The desk's own prompt is published by `npm run prompt:publish -- --variant` and pinned by the
// release gate (lesson 18); SYSTEM_PROMPT is its local fallback before lesson 23.
const DESK_PROMPTS = new Set(["SYSTEM_PROMPT", "DESK_PROMPT"]);

test("every agent prompt constant is declared to Langfuse prompt management", () => {
  const missing: string[] = [];
  for (const file of sources("src")) {
    const text = readFileSync(path.join(root, file), "utf8");
    for (const [, name] of text.matchAll(/export const ([A-Z_]+_PROMPT)\b/g)) {
      if (DESK_PROMPTS.has(name!)) continue;
      if (!new RegExp(`definePrompt\\("hcp-[a-z0-9-]+", ${name}\\)`).test(text)) missing.push(`${file} ${name}`);
    }
  }
  assert.deepEqual(missing, [], "each needs `definePrompt(\"hcp-...\", X_PROMPT)` and readPrompt at its call");
});

test("no model call sends a prompt constant itself, only the text read from Langfuse", () => {
  const raw = sources("src").filter((file) => /content: `?\$?\{?[A-Z_]+_PROMPT\b/.test(readFileSync(path.join(root, file), "utf8")));
  assert.deepEqual(raw, []);
});

test("every measure starts through evalRunner, which pins each agent prompt to its production version", () => {
  const direct = [...sources("scripts"), ...sources("src")].filter(
    (file) => !file.endsWith("agent-prompts.ts") && readFileSync(path.join(root, file), "utf8").includes('useService("eval-runner")')
  );
  assert.deepEqual(direct, [], 'call `await evalRunner()` from scripts/agent-prompts.ts instead of useService("eval-runner")');
});

test("the prompts are found by reading the code, one text per name", async () => {
  const files = promptFiles().map((file) => path.relative(root, file));
  assert.ok(files.includes(path.join("src", "server", "verifier.ts")), files.join(", "));
  const prompts = await agentPrompts();
  assert.equal(prompts.size, files.reduce((n, file) => n + (readFileSync(path.join(root, file), "utf8").match(/definePrompt\(/g) ?? []).length, 0));
  for (const [name, text] of prompts) {
    assert.match(name, /^hcp-[a-z0-9-]+$/);
    assert.ok(text.trim().length > 0, name);
  }
});

// ADR 0002: a prompt states a role and the reasoning steps, never our data. A prompt that names a
// brand, a document or a company, or quotes a label, a case or a report, passes our evals by
// knowing them and teaches nothing for a new medicine. Everything forbidden is read from data/hcp,
// so a new medicine or case is covered with no change here.
const DATA = path.join(root, "data", "hcp");
const TEXT_FILE = /\.(md|jsonl?|ya?ml|csv|txt|xml|sql)$/;
const normal = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const dataText = () =>
  readdirSync(DATA, { recursive: true, encoding: "utf8" })
    .filter((file) => TEXT_FILE.test(file))
    .map((file) => normal(readFileSync(path.join(DATA, file), "utf8")))
    .join(" | ");
const SPAN = 6; // words: shorter runs are ordinary English ("the doctor asked for a")

export async function namesInPrompts() {
  const { DESK_PROMPT } = await import("../src/server/desk-prompt");
  const { LABEL_SECTIONS } = await import("../src/server/labels");
  const { loadAllCases } = await import("./hcp-cases");
  const prompts = new Map(await agentPrompts());
  prompts.set("desk", DESK_PROMPT);
  const names = new Set(LABEL_SECTIONS.flatMap((s) => [s.brandId.replace(/^brand_/, ""), s.docId, s.tenantId]));
  const data = dataText();
  const caseWords = loadAllCases().flatMap((c) => c.input.messages.filter((m) => m.role === "user").map((m) => normal(m.content)));
  const hits: string[] = [];
  for (const [name, text] of prompts) {
    const plain = ` ${normal(text)} `;
    for (const id of names) if (plain.includes(` ${normal(id)} `)) hits.push(`${name}: names "${id}"`);
    // A quoted example is a sample of input. One found word for word in our data was copied from it:
    // three words or more (two are ordinary English: "an adult"), or a name, every word capitalised.
    for (const [, quote] of text.matchAll(/["“]([^"”]+)["”]/g)) {
      if (/^[a-z]+(_[a-z]+)+$/.test(quote!)) continue; // an output value the schema defines, not data
      const q = normal(quote!);
      const isName = /^[A-Z][a-z]+(\s[A-Z][a-z]+)+$/.test(quote!.trim());
      if ((q.split(" ").length >= 3 || isName) && data.includes(q)) hits.push(`${name}: quotes our data "${quote}"`);
    }
    const words = normal(text).split(" ");
    for (let i = 0; i + SPAN <= words.length; i++) {
      const run = words.slice(i, i + SPAN).join(" ");
      if (caseWords.some((c) => c.includes(run))) hits.push(`${name}: repeats a case question "${run}"`);
    }
  }
  return [...new Set(hits)];
}

test("no prompt names a brand, a document or a company, or quotes our labels, cases or reports", async () => {
  assert.deepEqual(await namesInPrompts(), []);
});

// A prompt change is measured before it reaches production: publish it with `--label staging`, run
// the measure with `--label staging`. The pinned text must still be the code's, on any label, so a
// measure never scores a text this checkout does not hold.
test("a measure pins the label its --label flag names, and refuses a text that is not the code's", () => {
  assert.equal(measureLabel(["node", "ae-eval.ts"]), "production");
  assert.equal(measureLabel(["node", "ae-eval.ts", "--label", "staging"]), "staging");
  assert.equal(pinDrift("same", "same", "hcp-safety-detect", "staging"), null);
  assert.match(pinDrift("old", "new", "hcp-safety-detect", "staging") ?? "", /--agents --label staging/);
  assert.match(pinDrift("old", "new", "hcp-safety-detect", "production") ?? "", /--agents --label production/);
});
