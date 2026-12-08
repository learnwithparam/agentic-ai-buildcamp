import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSeededNames } from "./plain-english";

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
