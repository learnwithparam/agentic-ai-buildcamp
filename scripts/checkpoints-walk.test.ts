import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { checkWalk, compareOutput, emailOf, formatRow, parseRows, parseRuns, parseWalk, questionMisses, capturesFlows, setupSteps, walkedLesson, syncTags, walkedGreen, writeRow, settingsLinks, linkSettings, tagTree, restoreSharedState, PLATFORM_PROJECT, STACK_DOWN, type WalkRow } from "./checkpoints-walk";
import { SHARED_STATE } from "./setup";

const page = [
  "# A lesson",
  "",
  "```walk",
  '{ "user": "ana", "ask": "What is the dose?", "route": "answer", "sections": ["cardionex-uspi-v2 2.2"], "cites": true }',
  '{ "user": "chidi", "ask": "And for kids?", "route": "stop" }',
  "```",
  "",
].join("\n");

test("a walk block gives one question per line", () => {
  const { asks, errors } = parseWalk(page);
  assert.deepEqual(errors, []);
  assert.equal(asks.length, 2);
  assert.deepEqual(asks[0], { user: "ana", ask: "What is the dose?", route: "answer", sections: ["cardionex-uspi-v2 2.2"], cites: true });
  assert.deepEqual(asks[1].sections, []);
  assert.equal(asks[1].cites, false);
});

test("a bad JSON line fails with its line number in the page", () => {
  const broken = page.replace('{ "user": "chidi"', '{ "user": chidi');
  const { asks, errors } = parseWalk(broken);
  assert.equal(asks.length, 1);
  assert.match(errors[0], /^walk block line 5: not JSON/);
});

test("a line without a route fails with its line number", () => {
  const { errors } = parseWalk(page.replace(', "route": "stop"', ""));
  assert.match(errors[0], /^walk block line 5: needs route/);
});

const lesson = [
  "Run it:",
  "",
  "<!-- run -->",
  "```bash",
  "echo 4 of 7",
  "```",
  "",
  "<!-- output -->",
  "```text",
  "label checks 4 of 7",
  "",
  "done",
  "```",
  "",
  "Not marked, so not run:",
  "```bash",
  "echo skipped",
  "```",
].join("\n");

test("only a bash block after <!-- run --> is run, with the block after <!-- output -->", () => {
  const runs = parseRuns(lesson);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].command, "echo 4 of 7");
  assert.equal(runs[0].line, 4);
  assert.equal(runs[0].quoted, "label checks 4 of 7\n\ndone");
});

test("a quoted line that the run printed passes", () => {
  assert.deepEqual(compareOutput("label checks 4 of 7\ndone", "start\n  label checks 4 of 7  \ndone\n"), []);
});

test("a quoted line that is missing fails", () => {
  const [problem] = compareOutput("label checks 4 of 7\ndone", "label checks 4 of 7\n");
  assert.match(problem, /^missing: .*"done"/);
});

test("a changed number fails as changed numbers, not as missing", () => {
  const [problem] = compareOutput("label checks 4 of 7", "label checks 5 of 7");
  assert.match(problem, /^numbers changed: .*"label checks 4 of 7".*"label checks 5 of 7"/);
});

const row: WalkRow = { tag: "checkpoint/20-rag", tree: "0123456789abcdef0123", date: "2026-11-26", questions: [2, 2], runs: [1, 1], traces: ["t1", "t2"], failure: "" };

test("the row writer formats a row and replaces the tag's older row, in lesson order", () => {
  assert.equal(formatRow(row), "| checkpoint/20-rag | 0123456789ab | 2026-11-26 | 2 of 2 | 1 of 1 | t1, t2 | none |");
  const first = writeRow(undefined, row);
  const other = writeRow(first, { ...row, tag: "checkpoint/05-dataset", tree: "aaaaaaaaaaaaaaaa" });
  assert.deepEqual(parseRows(other).map((each) => each.tag), ["checkpoint/05-dataset", "checkpoint/20-rag"]);
  const again = writeRow(other, { ...row, tree: "bbbbbbbbbbbbbbbb", failure: 'a | b "x"' });
  assert.deepEqual(parseRows(again).map((each) => each.tree), ["aaaaaaaaaaaa", "bbbbbbbbbbbb"]);
  assert.match(again, /a \/ b "x"/);
});

const TAGS = ["checkpoint/19-cli", "checkpoint/20-rag"];
const tips: Record<string, string> = { "checkpoint/19-cli": "1111111111111111", "checkpoint/20-rag": "0123456789abcdef0123" };
const treeOf = (tag: string) => tips[tag];

test("a row for every tag at its tree passes", () => {
  const text = writeRow(writeRow(undefined, { ...row, tag: "checkpoint/19-cli", tree: "1111111111111111" }), row);
  assert.deepEqual(checkWalk({ text, tags: TAGS, treeOf }), []);
});

test("a tag with no row fails", () => {
  const text = writeRow(undefined, row);
  assert.match(checkWalk({ text, tags: TAGS, treeOf })[0], /checkpoint\/19-cli has no row/);
});

test("a row that names other files than the tag holds fails", () => {
  const text = writeRow(writeRow(undefined, { ...row, tag: "checkpoint/19-cli", tree: "9999999999999999" }), row);
  assert.match(checkWalk({ text, tags: TAGS, treeOf })[0], /row for checkpoint\/19-cli names 999999999999.*Walk it again/);
});

test("a tag the clone does not have is skipped", () => {
  const text = writeRow(undefined, row);
  assert.deepEqual(checkWalk({ text, tags: TAGS, treeOf: (tag) => (tag === "checkpoint/20-rag" ? tips[tag] : undefined) }), []);
});

test("before the file exists, not walked yet is a problem only on a release", () => {
  assert.deepEqual(checkWalk({ tags: TAGS, treeOf }), []);
  assert.match(checkWalk({ tags: TAGS, treeOf, release: true })[0], /not walked yet/);
});

test("a question is judged on route, sections and citation", () => {
  const want = parseWalk(page).asks[0];
  const seen = { tier: "answer", sections: ["cardionex-uspi-v2 2.2"], reply: "5 mg [cardionex-uspi-v2, 2.2]" };
  const cited = (reply: string) => /\[.+\]/.test(reply);
  assert.deepEqual(questionMisses(want, seen, cited), []);
  assert.match(questionMisses(want, { ...seen, tier: "stop" }, cited)[0], /route was stop, wanted answer/);
  assert.match(questionMisses(want, { ...seen, sections: ["x 1"] }, cited)[0], /none of cardionex-uspi-v2 2\.2 was found/);
  assert.match(questionMisses(want, { ...seen, reply: "5 mg" }, cited)[0], /no citation/);
});

// A label often states one fact in several sections (highlights, dosing, contraindications), so a
// walk line lists the sections that state it and the search must find at least one.
test("a question passes when the search finds any one of the sections that state its fact", () => {
  const want = { user: "ana", ask: "washout?", route: "answer", sections: ["l 2.6", "l 4", "l 0.0"], cites: false };
  const seen = { tier: "answer", sections: ["l 0.0", "l 2.2"], reply: "" };
  assert.deepEqual(questionMisses(want, seen, () => true), []);
  assert.match(questionMisses(want, { ...seen, sections: ["l 2.2"] }, () => true)[0], /none of l 2\.6, l 4, l 0\.0 was found \(found l 2\.2\)/);
});

test("a demo user is an email or a first name", () => {
  assert.equal(emailOf("ana"), "ana.rivera@pharma-a.example.com");
  assert.equal(emailOf("a@b.example.com"), "a@b.example.com");
  assert.throws(() => emailOf("nobody"), /not a demo user/);
});

test("the tags come from the sync script's list", () => {
  const tags = syncTags("TAGS=(\n  checkpoint/00-setup\n  checkpoint/01-base-app\n)\nfoo checkpoint/x\n");
  assert.deepEqual(tags, ["checkpoint/00-setup", "checkpoint/01-base-app"]);
});

test("a tag runs only the setup steps its own package.json holds, as a learner on that tag would", () => {
  assert.deepEqual(setupSteps({ dev: "vite", check: "tsx --test" }), []);
  assert.deepEqual(setupSteps({ setup: "tsx scripts/setup.ts", dev: "vite" }), ["setup"]);
});

test("flows are captured only on a tag whose app has sign-in, because the capture asks as a signed-in doctor", () => {
  assert.equal(capturesFlows((file) => file === "src/server/app.ts"), false);
  assert.equal(capturesFlows((file) => file === "src/server/auth.ts"), true);
});

// Tag N holds nothing of lesson N (scripts/sync-checkpoints.sh), so a lesson page's walk block
// describes what the next tag can do.
test("a tag walks the page of the lesson that finished on it, and the first tag walks none", () => {
  assert.equal(walkedLesson("21-citations"), "20");
  assert.equal(walkedLesson("01-base-app"), "00");
  assert.equal(walkedLesson("10-ai-gateway"), "09");
  assert.equal(walkedLesson("00-setup"), undefined);
});

// docs/measures.md checkpoints.tags_walked_green comes from these rows, never typed by hand.
test("a tag counts as walked green only when its row passed on the tag's files", () => {
  const text = writeRow(writeRow(undefined, { ...row, tag: "checkpoint/19-cli", tree: "1111111111111111", failure: "route was none" }), row);
  assert.equal(walkedGreen({ text, tags: TAGS, treeOf }), 1);
  assert.equal(walkedGreen({ text, tags: TAGS, treeOf: (tag) => (tag === "checkpoint/20-rag" ? "ffffffffffffffff" : tips[tag]) }), 0);
  assert.deepEqual(checkWalk({ text, tags: TAGS, treeOf, measured: 1 }), []);
  assert.match(checkWalk({ text, tags: TAGS, treeOf, measured: 2 }).at(-1) ?? "", /says 2 tags walked green, the rows say 1/);
});

// A learner's clone keeps its untracked settings files when it changes tags. A tag tree without
// langfuse/.env made the tag's setup start a second Langfuse under the same compose project, with
// new secrets, which took the running Langfuse down (28 Nov 2026).
test("a tag tree links the settings files a learner's clone keeps, and a missing one stops the walk", () => {
  const all = (file: string) => file.endsWith(".env");
  const hasLangfuse = (file: string) => file === "langfuse/docker-compose.yml";
  assert.deepEqual(settingsLinks("/src", hasLangfuse, all), [".env", "langfuse/.env"]);
  assert.deepEqual(settingsLinks("/src", () => false, all), [".env"]);
  assert.throws(() => settingsLinks("/src", hasLangfuse, (file) => file === "/src/.env"), /no langfuse\/\.env in \/src.*WALK_SETTINGS_DIR/);
  assert.throws(() => settingsLinks("/src", () => false, () => false), /no \.env in \/src/);
});

// 1 Dec 2026: walked from a worktree with no settings file, the flow capture failed from tag 12 on,
// and the last restore made a new file with random passwords that Keycloak refused.
test("the walk's own checkout borrows the settings it lacks and gives them back", () => {
  const source = mkdtempSync(path.join(os.tmpdir(), "walk-source-"));
  const own = mkdtempSync(path.join(os.tmpdir(), "walk-own-"));
  const read = (name: string) => readFileSync(path.join(own, name), "utf8");
  try {
    writeFileSync(path.join(source, "first"), "theirs");
    writeFileSync(path.join(source, "second"), "borrowed");
    writeFileSync(path.join(own, "first"), "mine");
    const giveBack = linkSettings(source, own, ["first", "second"]);
    assert.equal(read("first"), "mine");
    assert.equal(read("second"), "borrowed");
    giveBack();
    assert.equal(existsSync(path.join(own, "second")), false);
    assert.equal(existsSync(path.join(own, "first")), true);
    assert.equal(existsSync(path.join(source, "second")), true);
    assert.throws(() => linkSettings(source, own, ["third"]), /no third in .*WALK_SETTINGS_DIR/);
  } finally {
    rmSync(source, { recursive: true, force: true });
    rmSync(own, { recursive: true, force: true });
  }
});

// Measured 28 Nov 2026: rows walked on tags a local sync built could never match the tags the
// GitHub Action pushed, because each sync makes its own commit for the same files.
test("a tag rebuilt with the same files by another sync keeps its walked row", () => {
  const repo = mkdtempSync(path.join(os.tmpdir(), "walk-tree-"));
  try {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
    git("init", "-q");
    writeFileSync(path.join(repo, "a.txt"), "lesson\n");
    git("add", "a.txt");
    git("commit", "-qm", "local sync");
    git("tag", "checkpoint/20-rag");
    const walked = writeRow(undefined, { ...row, tree: tagTree("checkpoint/20-rag", repo) ?? "" });
    git("commit", "-q", "--amend", "-m", "the action's sync", "--date", "2030-01-01T00:00:00");
    git("tag", "-f", "checkpoint/20-rag");
    assert.equal(walkedGreen({ text: walked, tags: ["checkpoint/20-rag"], treeOf: (tag) => tagTree(tag, repo) }), 1);
  } finally {
    // A failed assertion must not leave the repo behind (two were left on 28 Nov 2026).
    rmSync(repo, { recursive: true, force: true });
  }
});

// Seen 30 Nov 2026 (issue #157): fixing one number in a lesson page moved all 24 tag trees, so every
// row went stale and only a paid walk of all 24 tags could clear check-repo. The walk reads a tag's
// code and the walk and run blocks of its own lesson page, never the prose around them.
test("a lesson page prose edit keeps a walked row; a code edit or a walk block edit makes it stale", () => {
  const repo = mkdtempSync(path.join(os.tmpdir(), "walk-key-"));
  try {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
    const write = (file: string, text: string) => {
      mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      writeFileSync(path.join(repo, file), text);
    };
    const page = (prose: string, ask: string) => `# Lesson 19\n\n${prose}\n\n\`\`\`walk\n${JSON.stringify({ user: "doctor", ask, route: "answer" })}\n\`\`\`\n\n<!-- run -->\n\`\`\`bash\nnpm run evals\n\`\`\`\n`;
    const cut = () => {
      git("add", "-A");
      git("commit", "-qm", "sync");
      git("tag", "-f", "checkpoint/20-rag");
    };
    const stale = (walked: string) => walkedGreen({ text: walked, tags: ["checkpoint/20-rag"], treeOf: (tag) => tagTree(tag, repo) }) === 0;
    git("init", "-q");
    write("src/app.ts", "export const a = 1;\n");
    write("docs/learner/19-rag.md", page("The dose is 5 mg.", "What is the dose?"));
    write("docs/learner/18-evals.md", "Another lesson.\n");
    write("scripts/lesson-files.json", "{}\n");
    write("scripts/plain-english.ts", "export const rule = 1;\n");
    cut();
    const walked = writeRow(undefined, { ...row, tree: tagTree("checkpoint/20-rag", repo) ?? "" });

    write("docs/learner/19-rag.md", page("The dose is 10 mg, fixed after a review.\n\nA new paragraph.", "What is the dose?"));
    write("docs/learner/18-evals.md", "Another lesson, edited.\n");
    write("docs/learner/diagram.png", "png");
    write("scripts/lesson-files.json", '{"moved": 1}\n');
    write("README.md", "Edited.\n");
    write("docs/walkthrough.md", "Edited.\n");
    write("case-studies/desk.md", "A renamed drawing link.\n");
    write("scripts/plain-english.ts", "export const rule = 2;\n");
    cut();
    assert.equal(stale(walked), false, "prose, other pages, case studies, images, the manifest and the page checker are not read by the walk");

    write("docs/learner/19-rag.md", page("The dose is 10 mg, fixed after a review.\n\nA new paragraph.", "What is the maximum dose?"));
    cut();
    assert.equal(stale(walked), true, "a walk question the walk asks changed");

    write("docs/learner/19-rag.md", page("The dose is 5 mg.", "What is the dose?"));
    write("src/app.ts", "export const a = 2;\n");
    cut();
    assert.equal(stale(walked), true, "code changed");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("the walk restarts the platform containers before this checkout's own setup steps", () => {
  const calls: string[] = [];
  restoreSharedState((command, args) => {
    calls.push([command, ...args].join(" "));
    return { status: 0, stdout: args[0] === "ps" ? "a1\nb2\n" : "" };
  });
  assert.equal(calls[0], `docker ps -q --filter label=com.docker.compose.project=${PLATFORM_PROJECT}`);
  assert.equal(calls[1], "docker restart a1 b2");
  assert.equal(calls[2], `npm run --silent ${SHARED_STATE[0].script}`);
  assert.equal(calls.length, 2 + SHARED_STATE.length);
});

// Lessons 20 to 22 start docling under the "ingest" profile. A plain `down` leaves it behind.
test("the walk stops the services of every compose profile", () => {
  assert.equal(STACK_DOWN.join(" "), "compose --env-file .env -f infra/docker-compose.yml --profile * down");
});

test("a redrawn picture keeps the walked row, and a changed source file does not", () => {
  const repo = mkdtempSync(path.join(os.tmpdir(), "walk-tree-"));
  try {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
    const commit = (file: string, text: string) => {
      mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      writeFileSync(path.join(repo, file), text);
      git("add", file);
      git("commit", "-qm", file);
      git("tag", "-f", "checkpoint/20-rag");
      return tagTree("checkpoint/20-rag", repo);
    };
    git("init", "-q");
    commit("docs/images/canvas/a.svg", "first drawing");
    const walked = commit("src/a.ts", "export const a = 1;");
    assert.equal(commit("docs/images/canvas/a.svg", "second drawing"), walked);
    assert.notEqual(commit("src/a.ts", "export const a = 2;"), walked);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
