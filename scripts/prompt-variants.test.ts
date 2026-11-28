import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// medinfo-agent.ts builds its OpenAI client on import. CI has no key, and this test calls no model.
process.env.OPENAI_API_KEY ||= "not-used-by-this-test";
const { SYSTEM_PROMPT } = await import("../src/server/medinfo-agent");
const PROMPT_VARIANTS_MODULE = await import("./prompt-variants");
const { ASK_FIRST_RULE, PROMPT_VARIANTS } = PROMPT_VARIANTS_MODULE;

test("the ask-first variant is the system prompt plus one line", () => {
  const before = SYSTEM_PROMPT.split("\n");
  const after = PROMPT_VARIANTS["ask-first"].split("\n");
  assert.equal(after.length, before.length + 1);
  assert.deepEqual(after.filter((line) => line !== ASK_FIRST_RULE), before);
});

test("lesson 03 shows the same line the script publishes", () => {
  const page = readFileSync(new URL("../docs/learner/03-prompt-management.md", import.meta.url), "utf8");
  assert.ok(page.includes(ASK_FIRST_RULE), "docs/learner/03-prompt-management.md does not show ASK_FIRST_RULE");
});

// Lesson 04 ends with this prompt and lesson 07 tells learners to paste it, so both pages must
// show it word for word. Lesson 04 quotes it, so a leading "> " on each line is allowed there.
test("lessons 04 and 07 show the error-analysis prompt the script publishes", () => {
  const prompt = PROMPT_VARIANTS["error-analysis"].trim();
  for (const file of ["04-monitoring/error-analysis.md", "07-evaluation.md"]) {
    const page = readFileSync(new URL(`../docs/learner/${file}`, import.meta.url), "utf8");
    const unquoted = page.replace(/^> ?/gm, "");
    assert.ok(unquoted.includes(prompt), `docs/learner/${file} does not show the error-analysis prompt`);
  }
});

// Lesson 11 tells learners to publish the signed-in prompt and shows it, so the page must match.
test("lesson 11 shows the signed-in prompt the script publishes", () => {
  const page = readFileSync(new URL("../docs/learner/11-sign-in-and-permissions.md", import.meta.url), "utf8");
  assert.ok(page.includes(PROMPT_VARIANTS["signed-in"].trim()), "docs/learner/11-sign-in-and-permissions.md does not show the signed-in prompt");
});

// Lesson 13 takes out the two lines the graph now keeps, and the page shows the result.
test("the tiered prompt is the signed-in prompt without the rules the graph keeps", () => {
  const tiered = PROMPT_VARIANTS.tiered;
  assert.doesNotMatch(tiered, /PV_ESCALATION|REVIEW_REQUIRED/);
  assert.equal(tiered.split("\n").length, PROMPT_VARIANTS["signed-in"].split("\n").length - 1);
  const page = readFileSync(new URL("../docs/learner/13-durable-state-and-review.md", import.meta.url), "utf8");
  assert.ok(page.includes(tiered.trim()), "docs/learner/13-durable-state-and-review.md does not show the tiered prompt");
});

// Lesson 20 adds one rule and asks for one bracket per section; the page shows both.
test("the library prompt is the tiered prompt plus the stricter-limit rule", () => {
  const { STRICTER_LIMIT_RULE } = PROMPT_VARIANTS_MODULE;
  const tiered = PROMPT_VARIANTS.tiered.split("\n");
  const library = PROMPT_VARIANTS.library.split("\n");
  assert.equal(library.length, tiered.length + 1);
  assert.ok(library.includes(STRICTER_LIMIT_RULE));
  assert.match(PROMPT_VARIANTS.library, /cite each fact as \[doc_id, section\], one bracket per section\./);
  const page = readFileSync(new URL("../docs/learner/20-rag.md", import.meta.url), "utf8");
  assert.ok(page.includes(STRICTER_LIMIT_RULE), "docs/learner/20-rag.md does not show the stricter-limit rule");
  assert.ok(page.includes("WORKSHOP_PROMPT_VARIANT=library npm run prompt:publish -- --label staging"), "docs/learner/20-rag.md does not show how to publish it");
});

// The production prompt is the Writer's, and the Writer is given one tool, submit_answer. Its
// prompt names that tool and no lookup: searching is the Research agent's job, and a prompt that
// told the Writer to call a tool it does not have would be a rule it cannot follow.
test("the production prompt names the one tool the Writer is given, and no other", async () => {
  const { SUBMIT_ANSWER } = await import("../src/server/writer");
  const { PRODUCTION_VARIANT } = await import("./setup");
  assert.equal(PRODUCTION_VARIANT, "per-company");
  const prompt = PROMPT_VARIANTS[PRODUCTION_VARIANT];
  assert.ok(prompt.includes(SUBMIT_ANSWER));
  const named = [...prompt.matchAll(/\b([a-z]+_[a-z_]+)\b/g)].map(([, name]) => name);
  const fields = ["doc_id", "effective_date", "not_in_label", "follow_up", "draft_for_review"];
  assert.deepEqual([...new Set(named)].filter((name) => name !== SUBMIT_ANSWER && !fields.includes(name)), []);
});

// 28 Nov 2026: setup published the Writer's text under the name tags 03 to 22 read, so tag 21's
// one desk agent was told to call a submit_answer tool it does not have and replied with nothing.
test("the Writer's prompt never shares a Langfuse name with the one desk agent's prompt", async () => {
  const { env } = await import("../src/server/env");
  const { WRITER_PROMPT_NAME } = await import("../src/server/desk-prompt");
  const { promptNameOf } = PROMPT_VARIANTS_MODULE;
  assert.notEqual(WRITER_PROMPT_NAME, env.langfusePromptName);
  for (const variant of Object.keys(PROMPT_VARIANTS) as Array<keyof typeof PROMPT_VARIANTS>) {
    const writer = PROMPT_VARIANTS[variant].includes("submit_answer");
    assert.equal(promptNameOf(variant), writer ? WRITER_PROMPT_NAME : env.langfusePromptName, variant);
  }
  // Every reader of the Writer's prompt asks for it by its own name.
  for (const file of ["../src/server/medinfo-agent.ts", "./release-gate.ts", "./run-dataset.ts", "./eval-agents.ts", "./heldout-eval.ts", "./publish-prompt.ts"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /prompt\.get\(env\.langfusePromptName/, file);
  }
});
