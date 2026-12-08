// What each checkpoint tag holds, worked out from scripts/lesson-files.json.
//
// Tag N is the start of lesson N: it holds the files the lessons before N added, each at the
// version those lessons left. The manifest says, for every tracked file on main, the lesson that
// adds it. A file that later lessons change lists them too, so a tag gets the version the lessons
// before it left, not the finished one. Lesson 0 is the starting repo: its files are on every tag.
//
// Nothing here reads git or the network. The sync script (scripts/sync-checkpoints.sh) calls the
// "plan" command below; the tests in scripts/sync-checkpoints.test.ts call the functions.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type Entry = number | number[] | "main";
// removed: a file a lesson deletes from main, with the lessons that add and change it, then the
// lesson that deletes it. Tags up to that lesson hold it, read from the commit before the deletion.
export type Manifest = { lessonEnd: Record<string, string>; files: Record<string, Entry>; removed?: Record<string, number[]> };

export const LESSONS = Array.from({ length: 24 }, (_, lesson) => lesson);
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const MANIFEST_FILE = path.join(HERE, "lesson-files.json");

// The command this file was run with, or null when it is imported. Real paths on both sides: the sync
// runs this file from $TMPDIR, which on macOS is a symlink (/var -> /private/var), and a plain
// comparison there never matched, so "plan" printed nothing and the sync emptied the tag.
export function commandOf(argv: string[], self: string): string | null {
  if (!argv[1] || realpathSync(argv[1]) !== realpathSync(self)) return null;
  if (argv[2] !== "plan" && argv[2] !== "derive") throw new Error(`lesson-tags: unknown command "${argv[2]}", expected plan or derive`);
  return argv[2];
}
const RUN_AS = commandOf(process.argv, fileURLToPath(import.meta.url));

export function loadManifest(file = MANIFEST_FILE): Manifest {
  return JSON.parse(readFileSync(file, "utf8")) as Manifest;
}

// A file changed on main after the last lesson ended (changed: git diff from lessonEnd to HEAD)
// belongs to the next lesson. If its entry stops before that lesson, every tag after its last
// listed lesson takes a copy no lesson left. Lesson 0 files are main's copy on every tag by design.
export function unlistedChanges(manifest: Manifest, changed: string[]): string[] {
  const last = Math.max(...Object.keys(manifest.lessonEnd).map(Number));
  const next = last + 1;
  return changed.flatMap((file) => {
    const entry = manifest.files[file];
    if (entry === undefined || entry === 0 || entry === "main") return [];
    const versions = versionsOf(entry);
    const latest = Math.max(...versions);
    if (latest >= next) return [];
    return [`scripts/lesson-files.json: ${file} changed after lesson ${last} ended, so list lesson ${next} for it (tags ${latest + 1} to ${next} hold the wrong copy).`];
  });
}

// The lessons that add or change a file, the lesson that adds it first. "main" has none.
export function versionsOf(entry: Entry): number[] {
  if (entry === "main") return [];
  return Array.isArray(entry) ? entry : [entry];
}

// A file added by lesson 0 is on every tag. A file added by lesson N is on every tag after N.
export function holds(entry: Entry, tag: number): boolean {
  const [added] = versionsOf(entry);
  return added !== undefined && (added === 0 || added < tag);
}

// The lesson whose version of the file tag N holds, or null when the tag does not hold the file.
export function versionOn(entry: Entry, tag: number): number | null {
  if (!holds(entry, tag)) return null;
  const seen = versionsOf(entry).filter((lesson) => lesson === 0 || lesson < tag);
  return Math.max(...seen);
}

// A tracked file's entry, or a removed file's. Every function below reads entries through this.
export function entryOf(manifest: Manifest, file: string): Entry {
  const entry = manifest.files[file] ?? manifest.removed?.[file];
  if (entry === undefined) throw new Error(`${file} is not in the manifest`);
  return entry;
}

function onTag(manifest: Manifest, file: string, tag: number): boolean {
  const removed = manifest.removed?.[file];
  if (removed) return holds(removed, tag) && tag <= removed[removed.length - 1]!;
  return holds(manifest.files[file], tag);
}

export function tagFiles(manifest: Manifest, tag: number): string[] {
  return [...Object.keys(manifest.files), ...Object.keys(manifest.removed ?? {})]
    .filter((file) => onTag(manifest, file, tag))
    .sort();
}

export type Source = { kind: "main" } | { kind: "commit"; ref: string } | { kind: "tag" };

// Where tag N's copy of a file comes from. The newest version is main's file. An older version is
// the file as main stood when the lesson before the next change ended. Before lesson 8 no commit
// holds a version of its own (the untraced app was cut by hand), so the tag keeps the copy it has.
export function sourceOf(manifest: Manifest, file: string, tag: number): Source {
  const entry = entryOf(manifest, file);
  const version = onTag(manifest, file, tag) ? versionOn(entry, tag) : null;
  if (version === null) throw new Error(`${file} is not on tag ${tag}`);
  const versions = versionsOf(entry);
  const next = versions[versions.indexOf(version) + 1];
  if (next === undefined) return { kind: "main" };
  const ref = manifest.lessonEnd[String(next - 1)];
  return ref ? { kind: "commit", ref } : { kind: "tag" };
}

// Where a lesson's page reads a file: as the lesson's end, tag lesson + 1, holds it. A later lesson
// may change the file on main, and the page still teaches the version its own lesson wrote.
export function lessonEndSource(manifest: Manifest, file: string, lesson: number): Source | null {
  if (!(file in manifest.files) && !(file in (manifest.removed ?? {}))) return null;
  return onTag(manifest, file, lesson + 1) ? sourceOf(manifest, file, lesson + 1) : null;
}

// ---- package.json: only the scripts whose files exist on the tag ------------------------------

const FILE = /(?:^|[\s"'])((?:scripts|src|infra|langfuse|data|docs)\/[\w./-]*\w|\.githooks)(?=$|[\s"'])/g;
const NPM_RUN = /npm(?: run |:)([\w:-]+)/g;

export function referencedFiles(command: string): string[] {
  return [...command.matchAll(FILE)].map((match) => match[1]);
}

// One `&&` step is kept when every file it names is on the tag and every npm script it calls is kept.
export function tagScripts(scripts: Record<string, string>, present: Set<string>): Record<string, string> {
  const filesPresent = (step: string) => referencedFiles(step).every((file) => [...present].some((have) => have === file || have.startsWith(`${file}/`)));
  let kept = { ...scripts };
  for (let changed = true; changed; ) {
    changed = false;
    for (const [name, command] of Object.entries(kept)) {
      const steps = command.split(" && ").filter((step) => filesPresent(step) && [...step.matchAll(NPM_RUN)].every((call) => call[1] in kept));
      const next = steps.join(" && ");
      if (next === command) continue;
      changed = true;
      if (steps.length === 0) delete kept[name];
      else kept[name] = next;
    }
  }
  // Keep the order package.json has on main.
  return Object.fromEntries(Object.keys(scripts).filter((name) => name in kept).map((name) => [name, kept[name]]));
}

export function tagPackage(packageJson: string, present: Set<string>): string {
  const pkg = JSON.parse(packageJson) as { scripts?: Record<string, string>; bin?: Record<string, string> };
  pkg.scripts = tagScripts(pkg.scripts ?? {}, present);
  // `bin` names what `build:cli` writes, so it goes when the script does.
  if (!("build:cli" in pkg.scripts)) delete pkg.bin;
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

// ---- the dataset copy and its coverage table: only what the tag holds ------------------------

export function tagLock(lockJson: string, present: Set<string>): string {
  const lock = JSON.parse(lockJson) as { files: Record<string, string> };
  lock.files = Object.fromEntries(Object.entries(lock.files).filter(([rel]) => present.has(`data/hcp/${rel}`)));
  return `${JSON.stringify(lock, null, 2)}\n`;
}

// A measure whose run file the tag lacks has nothing to check there, so its row goes, pending or
// measured. The walk's row is one: its run file stays on main, so tag 23 never depends on the walk.
export function tagMeasures(measures: string, present: Set<string>): string {
  return measures
    .split("\n")
    .filter((line) => {
      const link = /\]\((runs\/[^)]+)\)\s*\|\s*$/.exec(line)?.[1];
      return !link || present.has(`docs/${link}`);
    })
    .join("\n");
}

// A row keeps the cases the tag holds; a row left with none goes.
export function tagCoverage(coverage: string, caseIds: Set<string>): string {
  return coverage
    .split("\n")
    .flatMap((line) => {
      if (!line.startsWith("|") || /^\|\s*(Promise|-)/.test(line)) return [line];
      const cells = line.split("|").slice(1, -1);
      const ids = (cells[2] ?? "").split(",").map((id) => id.trim()).filter((id) => caseIds.has(id));
      if (ids.length === 0) return [];
      cells[2] = ` ${ids.join(", ")} `;
      return [`|${cells.join("|")}|`];
    })
    .join("\n");
}

export function caseIdsIn(yaml: string): string[] {
  return [...yaml.matchAll(/^ {2}- description: "\[([A-Z0-9-]+)\]/gm)].map((match) => match[1]);
}

// ---- a lesson page's "You add" list ------------------------------------------------------------

// The paths a page names under "## 3. Hands-On Steps", in the list after its "You add" line. A path that
// ends in a slash is a folder. Short names such as `Editor.tsx` have no slash and are skipped.
export function youAdd(page: string): string[] {
  const build = page.split(/^## 3\. Hands-On Steps$/m)[1]?.split(/^## /m)[0] ?? "";
  const lines = build.split("\n");
  const start = lines.findIndex((line) => /^You (add|change)\b/.test(line));
  if (start < 0) return [];
  const paths: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*$/.test(line) && paths.length > 0) break;
    if (!line.startsWith("- ")) continue;
    for (const token of line.replace(/:.*$/s, "").matchAll(/`([\w./-]+)`/g)) {
      if (token[1].includes("/")) paths.push(token[1]);
    }
  }
  return paths;
}

// The files a path names: the file itself (on main, or removed from main by a later lesson), or, for
// a folder, the files under it that this lesson adds or changes (a later lesson may add more to it).
export function expand(manifest: Manifest, name: string, lesson: number): string[] {
  if (name in manifest.files || name in (manifest.removed ?? {})) return [name];
  const folder = name.endsWith("/") ? name : `${name}/`;
  return Object.keys(manifest.files).filter((file) => file.startsWith(folder) && versionsOf(manifest.files[file]).includes(lesson));
}

// ---- the command the sync script calls -----------------------------------------------------------

// plan <tag> [manifest]: one line per file the tag holds, "path<TAB>main|tag|commit <ref>".
if (RUN_AS === "plan") {
  const tag = Number(process.argv[3]);
  const manifest = loadManifest(process.argv[4] ?? MANIFEST_FILE);
  for (const file of tagFiles(manifest, tag)) {
    const source = sourceOf(manifest, file, tag);
    console.log(`${file}\t${source.kind === "commit" ? `commit ${source.ref}` : source.kind}`);
  }
}

// derive <dir>: rewrite package.json, the dataset lock, the coverage table and the measures table inside a tag's tree
// so they list only what the tree holds.
function filesUnder(dir: string, prefix = ""): string[] {
  return readdirSync(path.join(dir, prefix)).flatMap((name) => {
    const rel = prefix ? `${prefix}/${name}` : name;
    return statSync(path.join(dir, rel)).isDirectory() ? filesUnder(dir, rel) : [rel];
  });
}

export function derive(dir: string) {
  const present = new Set(filesUnder(dir));
  const edit = (file: string, change: (text: string) => string) => {
    if (existsSync(path.join(dir, file))) writeFileSync(path.join(dir, file), change(readFileSync(path.join(dir, file), "utf8")));
  };
  edit("package.json", (text) => tagPackage(text, present));
  edit("data/hcp/dataset.lock.json", (text) => tagLock(text, present));
  const caseIds = new Set(
    [...present].filter((file) => /^data\/hcp\/evals\/[\w-]+\.yaml$/.test(file)).flatMap((file) => caseIdsIn(readFileSync(path.join(dir, file), "utf8"))),
  );
  edit("docs/coverage.md", (text) => tagCoverage(text, caseIds));
  edit("docs/measures.md", (text) => tagMeasures(text, present));
}

if (RUN_AS === "derive") {
  derive(process.argv[3]);
}
