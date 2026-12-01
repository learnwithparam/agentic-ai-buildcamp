import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import {
  caseIdsIn,
  commandOf,
  entryOf,
  expand,
  holds,
  LESSONS,
  loadManifest,
  referencedFiles,
  sourceOf,
  tagCoverage,
  tagMeasures,
  tagFiles,
  tagLock,
  tagPackage,
  tagScripts,
  unlistedChanges,
  versionOn,
  versionsOf,
  youAdd
} from "./lesson-tags";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SCRIPT = path.join(ROOT, "scripts/sync-checkpoints.sh");
// The sync script lives on main only, so on a checkpoint tag there is nothing to check.
const onMain = existsSync(SCRIPT);
const manifest = loadManifest();
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
const trackedFiles = () => execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
const pageOf = (lesson: number) => {
  const name = readdirSync(path.join(ROOT, "docs/learner")).find((file) => file.startsWith(`${String(lesson).padStart(2, "0")}-`) && file.endsWith(".md"));
  assert.ok(name, `no page for lesson ${lesson}`);
  return `docs/learner/${name}`;
};

test("the checkpoint sync defaults to the fetched origin/main and verifies every tag", { skip: !onMain }, () => {
  const script = read("scripts/sync-checkpoints.sh");
  // A local main can be far behind; syncing from it rebuilt tag 00 from an old tree once.
  assert.doesNotMatch(script, /SOURCE_REF="\$\{SOURCE_REF:-main\}"/);
  assert.match(script, /git fetch -q origin main\n\s*SOURCE_REF=origin\/main/);
  // --verify runs the check before the "already in sync" skip, so an unmoved tag is checked too.
  const verify = script.indexOf('if [[ "$VERIFY" -eq 1 ]]; then\n    echo "    npm run check"');
  const skip = script.indexOf('echo "    already in sync with $SOURCE_REF"');
  assert.ok(verify > 0 && skip > verify, "--verify must run npm run check before a tag in sync is skipped");
});

// Issue #158: a lesson 0 file read env.modelProvider, which older tags lack. tsx does not typecheck,
// so the PR and a walk of all 24 tags passed, and the sync failed on tag 00 after merge. Measured on
// 30 Nov 2026: with that read put back, --typecheck failed on tag 00 with the same TS2339 in 30 s.
test("PR CI typechecks every tag its cut moves", { skip: !onMain }, () => {
  const script = read("scripts/sync-checkpoints.sh");
  const ci = read(".github/workflows/check.yml");
  assert.match(ci, /SOURCE_REF=HEAD \.\/scripts\/sync-checkpoints\.sh --typecheck\n/);
  assert.ok(ci.indexOf("--typecheck") < ci.indexOf("npm run check"), "tags are cut and typechecked before the repo check reads them");
  const skip = script.indexOf('echo "    already in sync with $SOURCE_REF"');
  const typecheck = script.indexOf("check_with_tag_packages typecheck");
  assert.ok(skip > 0 && typecheck > skip, "only a moved tag is typechecked; a tag in sync was checked when it moved");
  assert.match(script, /--typecheck\) TYPECHECK=1 ;;/);
});

test("every tracked file on main has an owner lesson, and the manifest names no file that is gone", { skip: !onMain }, () => {
  const tracked = new Set(trackedFiles());
  const unowned = [...tracked].filter((file) => !(file in manifest.files));
  assert.deepEqual(unowned, [], `no lesson owns: ${unowned.join(", ")}. Add them to scripts/lesson-files.json.`);
  const gone = Object.keys(manifest.files).filter((file) => !tracked.has(file));
  assert.deepEqual(gone, [], `the manifest names files that are not tracked: ${gone.join(", ")}`);
  const back = Object.keys(manifest.removed ?? {}).filter((file) => tracked.has(file));
  assert.deepEqual(back, [], `"removed" names files main still tracks: ${back.join(", ")}`);
});

test("a file's lessons rise, and each is a lesson that exists", () => {
  for (const [file, entry] of Object.entries(manifest.files)) {
    if (entry === "main") continue;
    const lessons = Array.isArray(entry) ? entry : [entry];
    assert.ok(lessons.every((lesson) => LESSONS.includes(lesson)), `${file}: a lesson outside 0 to 23`);
    assert.deepEqual(lessons, [...new Set(lessons)].sort((a, b) => a - b), `${file}: lessons must rise, each once`);
  }
});

// The files a script names, read a second way: every word that looks like a path, whatever the
// filter in tagScripts thinks. A glob or a build folder is not a file the tag must hold.
function pathsNamed(command: string): string[] {
  return command
    .split(/[\s"']+/)
    .filter((word) => word && !word.startsWith("-") && !word.includes("*") && !word.startsWith("dist/") && !word.startsWith("npm:"))
    .filter((word) => /\.(ts|tsx|sh|mjs|ya?ml|json)$/.test(word) || word === ".githooks");
}

test("on every tag, each npm script names only files the tag holds", { skip: !onMain }, () => {
  const packageJson = read("package.json");
  for (const lesson of LESSONS) {
    const present = new Set(tagFiles(manifest, lesson));
    const scripts = (JSON.parse(tagPackage(packageJson, present)) as { scripts: Record<string, string> }).scripts;
    for (const [name, command] of Object.entries(scripts)) {
      for (const file of pathsNamed(command)) {
        const held = [...present].some((have) => have === file || have.startsWith(`${file}/`));
        assert.ok(held, `tag ${lesson}: the script "${name}" runs ${file}, which the tag does not hold`);
      }
      for (const called of command.matchAll(/npm(?: run |:)([\w:-]+)/g)) {
        assert.ok(called[1] in scripts, `tag ${lesson}: the script "${name}" calls "${called[1]}", which the tag does not have`);
      }
    }
  }
});

// The text of a file as tag N holds it: main's copy, or the older commit the manifest names. A
// hand-cut version (lessons 0 to 2) has no commit, so it is not read here.
const textCache = new Map<string, string | undefined>();
function textOn(file: string, tag: number): string | undefined {
  const source = sourceOf(manifest, file, tag);
  if (source.kind === "tag") return undefined;
  if (source.kind === "main") return read(file);
  const key = `${source.ref}:${file}`;
  if (!textCache.has(key)) {
    try {
      textCache.set(key, execFileSync("git", ["show", key], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 26 }));
    } catch {
      textCache.set(key, undefined);
    }
  }
  return textCache.get(key);
}

// The files in the tree tag N's copy of a file comes from: main's checkout, or the older commit.
const treeCache = new Map<string, Set<string>>();
function treeOf(file: string, tag: number): Set<string> {
  const source = sourceOf(manifest, file, tag);
  const ref = source.kind === "commit" ? source.ref : "HEAD";
  if (!treeCache.has(ref)) {
    const listed = source.kind === "commit" ? execFileSync("git", ["ls-tree", "-r", "--name-only", ref], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26 }) : execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26 });
    treeCache.set(ref, new Set(listed.split("\n")));
  }
  return treeCache.get(ref)!;
}

// The sync copies an older version from the commit lessonEnd names, and stops when the file is not
// in that commit. A file added after that commit cannot have an older version: its first owner is
// the lesson that really added it.
test("every older version a tag reads exists in the commit it is read from", { skip: !onMain }, () => {
  const missing = new Set<string>();
  for (const lesson of LESSONS) {
    for (const file of tagFiles(manifest, lesson)) {
      const source = sourceOf(manifest, file, lesson);
      if (source.kind === "commit" && textOn(file, lesson) === undefined) missing.add(`${file} is not in ${source.ref} (tag ${lesson})`);
    }
  }
  assert.deepEqual([...missing], []);
});

// A file on a tag needs every file it imports on that tag too. A tag's copy of a file is an older
// version when a later lesson changes it, so what it imports is read from that version.
test("on every tag, a file imports only files the tag holds", { skip: !onMain }, () => {
  const problems: string[] = [];
  for (const lesson of LESSONS) {
    const held = new Set(tagFiles(manifest, lesson));
    for (const file of held) {
      if (!/\.(ts|tsx)$/.test(file)) continue;
      const body = textOn(file, lesson);
      if (body === undefined) continue;
      for (const match of body.matchAll(/(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
        const base = path.posix.normalize(path.posix.join(path.posix.dirname(file), match[1]));
        const names = [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`];
        const target = names.find((name) => name in manifest.files || name in (manifest.removed ?? {}));
        // A file main deleted is in no entry unless "removed" names it, so its tag would lack it.
        const unnamed = names.find((name) => treeOf(file, lesson).has(name));
        if (!target && unnamed) problems.push(`tag ${lesson}: ${file} imports ${unnamed}, which no manifest entry names`);
        else if (target && !held.has(target)) problems.push(`tag ${lesson}: ${file} imports ${target}, which the tag lacks`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test("the script filter keeps a script whose files are there and drops the rest", () => {
  const scripts = { a: "tsx scripts/a.ts", b: "tsx scripts/b.ts", both: "npm run a && npm run b", gone: "npm run b" };
  assert.deepEqual(tagScripts(scripts, new Set(["scripts/a.ts"])), { a: "tsx scripts/a.ts", both: "npm run a" });
  assert.deepEqual(referencedFiles("tsx watch src/server/index.ts"), ["src/server/index.ts"]);
});

test("a lesson page lists the files it adds, and the tag before it does not hold them", { skip: !onMain }, () => {
  const problems: string[] = [];
  for (const lesson of LESSONS.filter((n) => n >= 10)) {
    const page = pageOf(lesson);
    const named = youAdd(read(page));
    if (named.length === 0) problems.push(`${page}: no "You add" list under "Build it"`);
    for (const name of named) {
      const files = expand(manifest, name, lesson);
      if (files.length === 0) problems.push(`${page}: ${name} is no file this lesson adds or changes`);
      for (const file of files) {
        const entry = entryOf(manifest, file);
        const own = `${page}: ${file}`;
        // Added by this lesson: not on its own tag. Changed by this lesson: its own tag holds an older version.
        if (!versionsOf(entry).includes(lesson)) problems.push(holds(entry, lesson) ? `${own} is already on tag ${lesson}` : `${own} is added by a later lesson`);
        else if (!holds(entry, lesson + 1)) problems.push(`${own} is missing from tag ${lesson + 1}, the next tag`);
        else if (versionOn(entry, lesson + 1) !== lesson) problems.push(`${own} is not at lesson ${lesson}'s version on tag ${lesson + 1}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

// The lesson an eval case belongs to is its `chapter`, except in medinfo.yaml: that file is the
// dataset lesson's own, and its cases name the chapter that makes them pass (a case is red on
// purpose until then), so they are on the tag from lesson 5 on.
const chaptersIn = (file: string) => [...new Set((parse(read(file)) as { tests: Array<{ metadata: { chapter: string } }> }).tests.map((test) => Number(test.metadata.chapter)))];
const evalFiles = Object.keys(manifest.files).filter((file) => /^data\/hcp\/evals\/[\w-]+\.yaml$/.test(file));

test("a tag holds no eval case from a later lesson", { skip: !onMain }, () => {
  const problems: string[] = [];
  for (const lesson of LESSONS) {
    const held = tagFiles(manifest, lesson).filter((file) => evalFiles.includes(file));
    for (const file of held.filter((name) => !name.endsWith("/medinfo.yaml"))) {
      const late = chaptersIn(file).filter((chapter) => chapter >= lesson);
      if (late.length > 0) problems.push(`tag ${lesson} holds ${file}, whose cases are chapter ${late.join(", ")}`);
    }
    // The case ids the tag holds are the ids its coverage table keeps.
    const ids = new Set(held.flatMap((file) => caseIdsIn(read(file))));
    const rows = tagCoverage(read("docs/coverage.md"), ids)
      .split("\n")
      .filter((line) => line.startsWith("|") && !/^\|\s*(Promise|-)/.test(line));
    for (const row of rows) {
      for (const id of row.split("|")[3].split(",").map((cell) => cell.trim())) {
        if (!ids.has(id)) problems.push(`tag ${lesson}: the coverage table names ${id}, a case the tag lacks`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test("each agent's eval file comes with the lesson its cases belong to", { skip: !onMain }, () => {
  for (const file of evalFiles.filter((name) => !name.endsWith("/medinfo.yaml"))) {
    const [added] = versionsOf(manifest.files[file]);
    assert.deepEqual(chaptersIn(file), [added], `${file}: its cases are chapter ${chaptersIn(file)}, but lesson ${added} adds the file`);
  }
});

test("a tag's dataset lock lists only the files the tag holds", { skip: !onMain }, () => {
  const present = new Set(tagFiles(manifest, 12));
  const lock = JSON.parse(tagLock(read("data/hcp/dataset.lock.json"), present)) as { files: Record<string, string> };
  assert.ok(Object.keys(lock.files).length > 0);
  for (const rel of Object.keys(lock.files)) assert.ok(present.has(`data/hcp/${rel}`), `${rel} is in the lock but not on tag 12`);
  assert.ok(!("evals/a2a.yaml" in lock.files), "lesson 15's cases are not on tag 12");
});

test("where a file's version comes from", () => {
  const entry = manifest.files["src/server/medinfo-agent.ts"];
  assert.deepEqual(sourceOf(manifest, "src/server/medinfo-agent.ts", 1), { kind: "tag" });
  assert.equal(sourceOf(manifest, "src/server/medinfo-agent.ts", 24).kind, "main");
  assert.equal(versionOn(entry, 0), 0);
  assert.equal(versionOn(manifest.files["src/server/gateway.ts"], 10), null);
});

// The sync runs lesson-tags.ts from $TMPDIR, a symlink on macOS (/var -> /private/var). The plan once
// came back empty there, and the sync deleted every file of tag 00 and staged node_modules instead.
test("the plan prints through a symlinked path, and an unknown command fails", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lesson-tags-"));
  try {
    const link = path.join(dir, "repo");
    symlinkSync(ROOT, link);
    const tsx = path.join(ROOT, "node_modules/.bin/tsx");
    const out = execFileSync(tsx, [path.join(link, "scripts/lesson-tags.ts"), "plan", "0", path.join(ROOT, "scripts/lesson-files.json")], { encoding: "utf8" });
    assert.match(out, /^tsconfig\.json\tmain$/m);
    assert.match(out, /^\.gitignore\tmain$/m);
    const self = path.join(ROOT, "scripts/lesson-tags.ts");
    assert.equal(commandOf(["node", path.join(link, "scripts/lesson-tags.ts"), "derive"], self), "derive");
    assert.equal(commandOf(["node", path.join(ROOT, "scripts/sync-checkpoints.test.ts"), "plan"], self), null);
    assert.throws(() => commandOf(["node", self, "plna"], self), /unknown command "plna"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the sync refuses an empty plan and a staged node_modules", { skip: !onMain }, () => {
  const script = read("scripts/sync-checkpoints.sh");
  assert.match(script, /if \[\[ -z "\$plan" \]\]; then[\s\S]*?exit 1/);
  assert.match(script, /git diff --cached --name-only -- node_modules[\s\S]*?exit 1/);
});

// Measured 28 Nov 2026: tag 23 held docs/measures.md with the walk's own row, so writing the walk's
// result changed tag 23's files and made its walked row stale. A row whose run file the tag lacks
// is dropped, pending or not, so the tag's files never depend on that run.
test("a measures row whose run file stays off the tag is dropped, pending or measured", () => {
  const table = [
    "| Part | Measure | Bar | Target | Measured | Run |",
    "| --- | --- | --- | --- | --- | --- |",
    "| PHI | phi.output_leaks | leaks | = 0 | 0 | [phi.json](runs/phi.json) |",
    "| Checkpoints | checkpoints.tags_walked_green | live | = 24 | pending | [checkpoints.json](runs/checkpoints.json) |",
    "| Search | search.recall | recall | >= 0.9 | pending | |",
    "",
  ].join("\n");
  const present = new Set(["docs/measures.md", "docs/runs/phi.json"]);
  const pending = tagMeasures(table, present);
  assert.doesNotMatch(pending, /checkpoints\./);
  assert.match(pending, /phi\.output_leaks/);
  assert.match(pending, /search\.recall/, "a pending row with no run file yet stays");
  const measured = tagMeasures(table.replace("| pending | [checkpoints", "| 24 | [checkpoints"), present);
  assert.equal(measured, pending, "the tag's file is the same before and after the walk is measured");
});

test("on main the walk row names its run file, so no tag carries it", { skip: !onMain }, () => {
  const row = read("docs/measures.md").split("\n").find((line) => line.includes("checkpoints.tags_walked_green")) ?? "";
  assert.match(row, /\]\(runs\/checkpoints\.json\)/);
  const manifest = loadManifest();
  for (const tag of LESSONS) assert.ok(!tagFiles(manifest, tag).includes("docs/runs/checkpoints.json"), `tag ${tag} carries the walk's run file`);
});

test("a file changed after the last lesson ended must list the next lesson, unless it is on every tag or main only", () => {
  const manifest = {
    lessonEnd: { "21": "aaa", "22": "bbb" },
    files: { "a.yaml": 15, "b.ts": [14, 21], "c.ts": [14, 23], "d.md": 0, "e.yml": "main" as const },
  };
  const problems = unlistedChanges(manifest, ["a.yaml", "b.ts", "c.ts", "d.md", "e.yml", "new.ts"]);
  assert.deepEqual(problems, [
    "scripts/lesson-files.json: a.yaml changed after lesson 22 ended, so list lesson 23 for it (tags 16 to 23 hold the wrong copy).",
    "scripts/lesson-files.json: b.ts changed after lesson 22 ended, so list lesson 23 for it (tags 22 to 23 hold the wrong copy).",
  ]);
});

// Measured 29 Nov 2026: with tag 23 still checked out, the pre-push hook ran that tag's gate on
// main's packages, failed to import one main had dropped, and no tag was pushed.
test("the sync returns to its starting checkout before it pushes tags", { skip: !onMain }, () => {
  assert.match(read("scripts/sync-checkpoints.sh"), /git checkout -q -f "\$START_REF"\n\s*git push --atomic --force origin/);
});

// Measured 29 Nov 2026 (#146): a --verify run moved all 24 tags locally, so the --push run after it
// moved none and exited without pushing, while every tag on origin was still the old one. What to
// push is read from origin itself, not from what this run moved.
test("--unpushed names each tag that origin lacks or holds at another commit", { skip: !onMain }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sync-push-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: path.join(dir, "work"), encoding: "utf8" });
    execFileSync("git", ["init", "-q", "--bare", path.join(dir, "origin.git")]);
    execFileSync("git", ["init", "-q", path.join(dir, "work")]);
    execFileSync("mkdir", ["-p", path.join(dir, "work/scripts")]);
    execFileSync("cp", [SCRIPT, path.join(dir, "work/scripts/sync-checkpoints.sh")]);
    git("remote", "add", "origin", path.join(dir, "origin.git"));
    git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "one");
    git("tag", "checkpoint/00-setup");
    git("tag", "checkpoint/01-base-app");
    git("push", "-q", "origin", "refs/tags/checkpoint/00-setup", "refs/tags/checkpoint/01-base-app");
    const unpushed = () => execFileSync("bash", ["scripts/sync-checkpoints.sh", "--unpushed"], { cwd: path.join(dir, "work"), encoding: "utf8" }).split("\n").filter(Boolean);
    assert.deepEqual(unpushed(), []);
    git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "two");
    git("tag", "-f", "checkpoint/01-base-app");
    git("tag", "checkpoint/02-tracing");
    assert.deepEqual(unpushed(), ["refs/tags/checkpoint/01-base-app", "refs/tags/checkpoint/02-tracing"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the sync puts the start branch back before it pushes the tags", { skip: !onMain }, () => {
  // 29 Nov 2026: the push ran from the last tag's checkout, so git ran that tag's pre-push hook
  // against main's packages, and the hook failed on a package main no longer has.
  const script = read("scripts/sync-checkpoints.sh");
  const restore = script.indexOf('git checkout -q -f "$START_REF"', script.indexOf('if [[ "$PUSH" -eq 1 ]]; then'));
  const push = script.indexOf("git push --atomic --force origin");
  assert.ok(push > 0, "the sync no longer pushes tags");
  assert.ok(restore > 0 && restore < push, "the push must run from the start branch, after the checkout goes back to it");
});
