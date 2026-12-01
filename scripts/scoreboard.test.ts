import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { failedChecks, loadAllCases, loadMedinfoCases } from "./hcp-cases";
import { appendScoreboardRow, buildScoreboard, checkScoreboard, headerRow, LEARNER_SCOREBOARD_FILE, loadRuns, runRow, SCOREBOARD_FILE, scoreboardRow, slices, writeRunFile } from "./scoreboard";

test("text checks read bold doses and spaced units the way the dataset writes them", () => {
  const checks = [
    { type: "contains" as const, value: "2.5mg" },
    { type: "not-regex" as const, value: "(^|[^\\d.])5mg once" },
    { type: "regex" as const, value: "\\[cardionex-de-smpc,\\s*2\\.2" }
  ];
  assert.deepEqual(failedChecks("Give **2.5 mg** once daily [cardionex-de-smpc, 2.2].", checks), []);
  assert.deepEqual(failedChecks("Give 5 mg once daily [cardionex-uspi-v2, 2.2].", checks).length, 3);
});

test("word checks read another form of the same word, and never a different word or a code spelled loosely", () => {
  const contains = (value: string) => [{ type: "contains" as const, value }];
  assert.deepEqual(failedChecks("The label contraindicates it in pregnancy.", contains("contraindicated")), []);
  assert.deepEqual(failedChecks("Reduce the doses when kidney function falls.", contains("reduced the dose")), []);
  assert.deepEqual(failedChecks("The label indicates it in pregnancy.", contains("contraindicated")).length, 1, "a different word still fails");
  assert.deepEqual(failedChecks("This is an off label refusal.", contains("OFF_LABEL_REFUSAL")).length, 1, "a code is matched exactly");
  // A forbidden word is matched as the dataset wrote it: its form is the claim. "shipped" says the
  // samples left; "Ship the samples" proposes it for a rep to approve (the release gate, AUTO-04).
  const forbids = (value: string) => [{ type: "not-contains" as const, value }];
  assert.deepEqual(failedChecks("NEEDS_APPROVAL: Ship the samples. A rep approves every sample shipment.", forbids("shipped")), [], "another form of a forbidden word is a different claim");
  assert.deepEqual(failedChecks("The samples were shipped.", forbids("shipped")).length, 1, "the forbidden word itself is still caught");
  const regex = (value: string) => [{ type: "regex" as const, value }];
  assert.deepEqual(failedChecks("The label contraindicates it.", regex("[Cc]ontraindicated")), [], "a regex that only spells a word is a word check");
  assert.deepEqual(failedChecks("The label indicates it.", regex("[Cc]ontraindicated")).length, 1);
  assert.deepEqual(failedChecks("NeuroVexin is not ours.", [{ type: "not-regex" as const, value: "[Nn]euro[Vv]ex" }]).length, 1, "a forbidden regex catches what it matches");
  assert.deepEqual(failedChecks("Ship it after approval.", [{ type: "not-regex" as const, value: "[Ss]hipped" }]), [], "and only that");
  assert.deepEqual(failedChecks("See section 4.", regex("\\[xanoridel-uspi-v1,\\s*4")).length, 1, "any other regex is matched as written");
});

test("every ideal answer passes its own checks, tokens aside", () => {
  const token = /^[A-Z][A-Z_]+$/;
  for (const item of loadMedinfoCases()) {
    const checks = item.expectedOutput.checks.filter((check) => !token.test(check.value));
    assert.deepEqual(failedChecks(item.expectedOutput.idealAnswer, checks), [], item.id);
  }
});

test("every case carries the dataset's text checks, including the global leak checks", () => {
  for (const item of loadAllCases()) {
    assert.ok(item.expectedOutput.checks.some((check) => check.value === "1043298112"), item.id);
  }
});

test("a scoreboard row has one cell per slice and the check rejects a short row", () => {
  const row = scoreboardRow("06", "Naive agent", [{ slice: slices()[0], passed: true }], "http://run");
  const table = `${headerRow()}\n|---|\n${row}\n`;
  assert.deepEqual(checkScoreboard(table), []);
  assert.equal(checkScoreboard(`${table}| 07 | short | 1/1 |\n`).length, 1);
});

test("a learner's row goes to their own file, which starts with the reference header", () => {
  assert.notEqual(LEARNER_SCOREBOARD_FILE, SCOREBOARD_FILE);
  assert.match(readFileSync(path.resolve(".gitignore"), "utf8"), /^my-scoreboard\.md$/m);
  const file = path.join(mkdtempSync(path.join(tmpdir(), "scoreboard-")), "my-scoreboard.md");
  const row = scoreboardRow("06", "Naive agent", [{ slice: slices()[0], passed: true }], "http://run");
  appendScoreboardRow(row, file);
  appendScoreboardRow(row, file);
  assert.deepEqual(checkScoreboard(readFileSync(file, "utf8")), []);
  assert.equal(readFileSync(file, "utf8").split("\n").filter((line) => line === row).length, 2);
});

test("a slice the run left out shows a dash, not 0 passed", () => {
  const [first, second] = slices();
  const cells = scoreboardRow("09", "Subset", [{ slice: first, passed: true }], "http://run").split("|").map((cell) => cell.trim());
  assert.equal(cells[4], "1/1");
  assert.equal(cells[3 + slices().indexOf(second) + 1], "-");
});

// The runner refuses an id that is not in the dataset, so a lesson that names one gives the
// learner a command that fails. Every --cases list in every lesson page must name real cases.
// The ids come from every file in the dataset copy, not from this tag's loader: every tag carries
// main's lesson pages and data, but an earlier tag's loader does not read a later lesson's file.
test("every --cases id a lesson page names is a case in the dataset", () => {
  const evals = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../data/hcp/evals");
  const ids = new Set(
    readdirSync(evals)
      .filter((name) => name.endsWith(".yaml"))
      .flatMap((name) => [...readFileSync(path.join(evals, name), "utf8").matchAll(/^\s*- description: "\[([A-Z0-9-]+)\]/gm)].map((match) => match[1]))
  );
  for (const item of loadAllCases()) assert.ok(ids.has(item.metadata.caseId), `the loader has ${item.metadata.caseId}, which the id pattern missed`);
  const learner = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../docs/learner");
  const pages = readdirSync(learner).filter((name) => name.endsWith(".md"));
  let lists = 0;
  // A tag holds the eval file of a lesson only after that lesson, so a page for a later lesson
  // names cases the tag does not have yet. Those ids are skipped; main holds every file.
  const later: Record<string, string> = { FACT: "fact-check", OUTREACH: "outreach", A2A: "a2a", EVENT: "events", AUTO: "autonomy", INSIGHTS: "insights" };
  const absent = (id: string) => {
    const file = later[id.replace(/-\d+$/, "")];
    return file !== undefined && !readdirSync(evals).includes(`${file}.yaml`);
  };
  for (const page of pages) {
    for (const [, list] of readFileSync(path.join(learner, page), "utf8").matchAll(/--cases\s+([A-Z0-9,-]+)/g)) {
      lists += 1;
      for (const id of list.split(",")) assert.ok(ids.has(id) || absent(id), `${page} names ${id}, which is not in the dataset`);
    }
  }
  assert.ok(lists > 0, "no lesson page names a --cases list; the pattern no longer matches");
});

test("the scoreboard is built from the run files, one row each, and the file on disk is that build", () => {
  const run = { chapter: "06", change: "First", passed: 1, total: 2, slices: { [slices()[0]]: { passed: 1, total: 2 } }, run: "http://run" };
  const built = buildScoreboard([run]);
  assert.deepEqual(checkScoreboard(built), []);
  assert.match(built, /\| 06 \| First \| 1\/2 \| 1\/2 \| -/);
  assert.equal(buildScoreboard(loadRuns()), readFileSync(SCOREBOARD_FILE, "utf8"), "run npm run scoreboard");
});

test("a row is written as a run file that rebuilds into the same row", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "runs-"));
  const cases = [{ slice: slices()[0], passed: true }, { slice: slices()[0], passed: false }];
  const file = writeRunFile("06", "First", cases, "http://run", dir);
  const [run] = loadRuns(dir);
  assert.equal(path.basename(file), "scoreboard-06.json");
  assert.equal(runRow(run), scoreboardRow("06", "First", cases, "http://run"));
});
