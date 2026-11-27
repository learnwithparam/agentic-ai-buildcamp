import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { agentPrompts, promptFiles } from "./agent-prompts";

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
