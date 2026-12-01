import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { loadManifest, versionsOf } from "./lesson-tags";

// Lesson pages went stale while the code moved on: a lesson deleted files and no page said so
// (#167), and new parts and measures were on no page. The pages are checked against the manifest
// and package.json, so a code change that no lesson explains fails here.
const root = path.resolve(import.meta.dirname, "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const folder = "docs/learner";
const pages = readdirSync(path.join(root, folder)).filter((name) => /^\d\d-/.test(name) && name.endsWith(".md"));
const pageOf = (lesson: number) => read(path.join(folder, pages.find((name) => Number(name.slice(0, 2)) === lesson)!));
const allPages = pages.map((name) => read(path.join(folder, name))).join("\n");
const manifest = loadManifest();

test("a file a lesson deletes is named on that lesson's page", () => {
  const missing = Object.entries(manifest.removed ?? {})
    .map(([file, lessons]) => ({ file, lesson: lessons[lessons.length - 1]! }))
    .filter(({ file, lesson }) => !pageOf(lesson).includes(path.basename(file)));
  assert.deepEqual(missing, []);
});

test("every server file a lesson adds is named on a lesson page", () => {
  const added = Object.entries(manifest.files)
    .filter(([file, entry]) => file.startsWith("src/server/") && (file.endsWith(".ts") || file.endsWith(".sql")) && entry !== "main" && versionsOf(entry)[0]! > 0)
    .map(([file]) => file)
    .filter((file) => !file.endsWith(".test.ts") && !file.endsWith(".live.ts"));
  assert.ok(added.length > 0);
  // A page names the file, or the folder under src/server that holds it.
  const named = (file: string) => allPages.includes(path.basename(file)) || (path.dirname(file) !== "src/server" && allPages.includes(`${path.dirname(file)}/\``));
  assert.deepEqual(added.filter((file) => !named(file)), []);
});

test("every measure script is named on a lesson page", () => {
  const scripts = Object.keys((JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts);
  assert.deepEqual(scripts.filter((name) => name.endsWith(":measure") && !allPages.includes(name)), []);
});
