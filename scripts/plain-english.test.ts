import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSeededNames, ledgerAdopted, ledgerProblems, sentenceHash } from "./plain-english";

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

test("a sentence with no easy entry in the ledger fails, a judged one passes", () => {
  const page = "# Title\n\nYou open the app. Then you leverage the paradigm.\n";
  const ledger = { easy: { [sentenceHash("You open the app.")]: 1 } };
  const problems = ledgerProblems("page.md", page, ledger);
  assert.equal(problems.length, 1);
  assert.match(problems[0].message, /1 sentence\(s\) not judged easy yet.*leverage/);
  assert.equal(ledgerProblems("page.md", page, { easy: { ...ledger.easy, [sentenceHash("Then you leverage the paradigm.")]: 1 } }).length, 0);
  assert.equal(ledgerProblems("page.md", page, null).length, 0);
});

test("the ledger hash matches teach's", () => {
  assert.equal(sentenceHash("You open the app."), "6f542cd4ab44");
});

test("a page the judge has not reached is not held yet, and one it has reached is", () => {
  const page = "You open the app. Then you leverage the paradigm.\n";
  assert.equal(ledgerAdopted(page, { easy: { [sentenceHash("Then you leverage the paradigm.")]: 1 } }), false);
  assert.equal(ledgerAdopted(page, null), false);
  assert.equal(ledgerAdopted(page, { easy: { [sentenceHash("You open the app.")]: 1 } }), true);
});
