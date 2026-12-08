import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkSeededNames, lessonPages, lessonShapeProblems } from "./plain-english";

const hits = (page: string) => checkSeededNames("page.md", page).length;

test("a seeded name in the page's own words fails", () => {
  assert.equal(hits("Ask about CardioNex next."), 1);
  assert.equal(hits("| Role | Company |\n| --- | --- |\n| Doctor | Pharma A |"), 1);
  assert.equal(hits("![Maya's inbox](inbox.png)"), 1);
  assert.equal(hits("```mermaid\nflowchart LR\n  A[\"Pharma B doctor\"]\n```"), 1);
});

test("a seeded value the reader types or sees passes", () => {
  assert.equal(hits('Type "What is the CardioNex dose?" and press **Ask about CardioNex**.'), 0);
  assert.equal(hits("Sign in as the doctor (`ana.rivera`), in `Pharma A`.\n\n> Ask Maya\n\n```bash\necho Chidi\n```"), 0);
});

test("lessonPages reads a nested page under a numbered lesson folder, and a page missing a part fails", () => {
  const root = mkdtempSync(join(tmpdir(), "lessons-"));
  mkdirSync(join(root, "docs", "learner", "04-monitoring"), { recursive: true });
  mkdirSync(join(root, "docs", "learner", "images"), { recursive: true });
  writeFileSync(join(root, "docs", "learner", "04-monitoring.md"), "# Top\n");
  writeFileSync(join(root, "docs", "learner", "04-monitoring", "nested.md"), "# Nested\n\n## 1. Hook & Goal\n");
  writeFileSync(join(root, "docs", "learner", "images", "skip.md"), "# Not a lesson\n");
  const pages = lessonPages(root).map((file) => file.slice(root.length + 1));
  assert.deepEqual(pages.sort(), ["docs/learner/04-monitoring.md", "docs/learner/04-monitoring/nested.md"]);
  const messages = lessonShapeProblems("nested.md", "# Nested\n\n## 1. Hook & Goal\n").map((problem) => problem.message).join("\n");
  assert.match(messages, /a lesson page has exactly/);
});
