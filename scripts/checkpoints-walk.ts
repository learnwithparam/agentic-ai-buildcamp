// npm run walk -- checkpoint/20-rag      walk one tag
// npm run walk -- --all                   walk every tag in sync-checkpoints.sh order
//
// Proves a checkpoint tag the way a learner meets it. For each tag it makes a git worktree under
// the OS temp dir, links the settings files of WALK_SETTINGS_DIR (default: this checkout) into it
// by path (settingsLinks; the files are never read here),
// installs, runs `npm run setup`, starts the app, then:
//   1. asks each question in the lesson page's `walk` block through the real /api and the real
//      model (the client in scripts/demo-turns.ts) and checks the route, the sections found and
//      that the answer cites;
//   2. runs each bash block marked <!-- run --> and checks that every line of the block marked
//      <!-- output --> right after it appears in the real output, with the same numbers;
//   3. captures docs/flows/<tag>/*.json (scripts/flows-capture.ts);
//   4. stops the app and any stack it started, and removes the worktree, also on Ctrl-C.
// It then writes one row per tag to docs/checkpoint-walk.md. scripts/check-repo.ts fails when a tag
// has no row, or its row names other files than the tag holds. A row names a hash of the tag's files, not its
// commit: the sync makes a new commit on every machine that runs it, while the same files keep one hash.
// Docs the walk never reads are not part of it, except the walk and run blocks of the tag's own lesson page.
//
// A walk block is a fenced block tagged `walk`, one JSON object per line:
//   { "user": "ana.rivera@pharma-a.example.com", "ask": "...", "route": "answer", "sections": ["cardionex-uspi-v2 2.2"], "cites": true }
// `user` is a demo user's email, or its first name. `sections` and `cites` are optional; `sections`
// lists the sections that state the fact, and the search must find at least one.
import { runMain } from "./run-main";
import { SHARED_STATE } from "./setup";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const WALK_FILE = "docs/checkpoint-walk.md";
const HEADER = "| Tag | Tree | Date | Questions | Run blocks | Traces | First failure |";
const COLUMNS = 7;

export type WalkAsk = { user: string; ask: string; route: string; sections: string[]; cites: boolean };
export type RunBlock = { line: number; command: string; quoted?: string };
export type WalkRow = { tag: string; tree: string; date: string; questions: [number, number]; runs: [number, number]; traces: string[]; failure: string };

// ---- reading the lesson page ----

const FENCE = /^```(\w*)\s*$/;

type Fence = { lang: string; start: number; body: string };

// Every fenced block with its language, the line it opens on (1-based) and its text.
function fences(text: string): Fence[] {
  const found: Fence[] = [];
  const lines = text.split("\n");
  for (let at = 0; at < lines.length; at++) {
    const open = FENCE.exec(lines[at]);
    if (!open) continue;
    const body: string[] = [];
    let end = at + 1;
    while (end < lines.length && !/^```\s*$/.test(lines[end])) body.push(lines[end++]);
    found.push({ lang: open[1], start: at + 1, body: body.join("\n") });
    at = end;
  }
  return found;
}

export function parseWalk(text: string): { asks: WalkAsk[]; errors: string[] } {
  const asks: WalkAsk[] = [];
  const errors: string[] = [];
  for (const block of fences(text).filter((fence) => fence.lang === "walk")) {
    block.body.split("\n").forEach((raw, index) => {
      if (!raw.trim()) return;
      const line = block.start + 1 + index;
      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch (error) {
        errors.push(`walk block line ${line}: not JSON (${(error as Error).message})`);
        return;
      }
      const item = value as Record<string, unknown>;
      const strings = ["user", "ask", "route"].filter((key) => typeof item?.[key] !== "string" || !(item[key] as string).trim());
      if (strings.length) return void errors.push(`walk block line ${line}: needs ${strings.join(", ")} as text`);
      const sections = item.sections ?? [];
      if (!Array.isArray(sections) || sections.some((each) => typeof each !== "string")) return void errors.push(`walk block line ${line}: sections must be a list of text`);
      if (item.cites !== undefined && typeof item.cites !== "boolean") return void errors.push(`walk block line ${line}: cites must be true or false`);
      asks.push({ user: item.user as string, ask: item.ask as string, route: item.route as string, sections: sections as string[], cites: item.cites === true });
    });
  }
  return { asks, errors };
}

// A bash block preceded by <!-- run -->, with the block after <!-- output --> that follows it, if any.
export function parseRuns(text: string): RunBlock[] {
  const lines = text.split("\n");
  const all = fences(text);
  // The fenced block that follows `marker`, which is the next non-blank line at or after `from` (0-based).
  const blockAfter = (marker: string, from: number): Fence | undefined => {
    let at = from;
    while (at < lines.length && !lines[at].trim()) at++;
    if (lines[at]?.trim() !== marker) return undefined;
    at++;
    while (at < lines.length && !lines[at].trim()) at++;
    return all.find((fence) => fence.start === at + 1);
  };
  const runs: RunBlock[] = [];
  lines.forEach((line, index) => {
    if (line.trim() !== "<!-- run -->") return;
    const command = blockAfter("<!-- run -->", index);
    if (!command || command.lang !== "bash") return;
    const commandEnd = command.start + command.body.split("\n").length + 1; // the line after the closing fence, 0-based
    const shown = blockAfter("<!-- output -->", commandEnd);
    runs.push({ line: command.start, command: command.body, quoted: shown?.body });
  });
  return runs;
}

const NUMBER = /\d+(?:\.\d+)?/g;

// Each non-blank quoted line must appear in the real output. A line that matches except for its
// numbers is reported as changed numbers, so a drift in a figure is not read as a missing line.
export function compareOutput(quoted: string, real: string): string[] {
  const actual = real.split("\n").map((line) => line.trim());
  const problems: string[] = [];
  for (const raw of quoted.split("\n")) {
    const wanted = raw.trim();
    if (!wanted || actual.some((line) => line.includes(wanted))) continue;
    const shape = wanted.replace(NUMBER, "#");
    const near = actual.find((line) => line.replace(NUMBER, "#").includes(shape));
    problems.push(near ? `numbers changed: the page quotes "${wanted}", the run printed "${near}"` : `missing: the page quotes "${wanted}", the run did not print it`);
  }
  return problems;
}

// ---- the table ----

export function formatRow(row: WalkRow): string {
  const cells = [row.tag, row.tree.slice(0, 12), row.date, `${row.questions[0]} of ${row.questions[1]}`, `${row.runs[0]} of ${row.runs[1]}`, row.traces.join(", ") || "none", row.failure || "none"];
  return `| ${cells.map((cell) => cell.replace(/\|/g, "/").replace(/\s+/g, " ")).join(" | ")} |`;
}

const tagNumber = (cells: string[]) => Number(/checkpoint\/(\d+)/.exec(cells[0] ?? "")?.[1] ?? 999);

export type StoredRow = { tag: string; tree: string; green: boolean };

export function parseRows(text: string): StoredRow[] {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.trim() === HEADER);
  if (start < 0) return [];
  const rows: StoredRow[] = [];
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith("|")) break;
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
    rows.push({ tag: cells[0], tree: cells[1], green: cells[6] === "none" });
  }
  return rows;
}

// Puts the row in the table, replacing the tag's older row, with the tags in lesson order.
export function writeRow(text: string | undefined, row: WalkRow): string {
  const intro = "# Checkpoint walk\n\nOne row per checkpoint tag, written by `npm run walk`. Do not edit a row by hand.\n\n";
  const kept = (text ? text.split("\n").slice(text.split("\n").findIndex((line) => line.trim() === HEADER) + 2) : []).filter((line) => line.startsWith("|"));
  const rows = kept.filter((line) => line.split("|")[1]?.trim() !== row.tag);
  rows.push(formatRow(row));
  rows.sort((a, b) => tagNumber(a.split("|").slice(1).map((cell) => cell.trim())) - tagNumber(b.split("|").slice(1).map((cell) => cell.trim())));
  return `${intro}${HEADER}\n| ${Array(COLUMNS).fill("---").join(" | ")} |\n${rows.join("\n")}\n`;
}

// The tags the sync script publishes, in order.
export function syncTags(script: string): string[] {
  return [...script.matchAll(/^\s+(checkpoint\/[\w.-]+)\s*$/gm)].map((match) => match[1]);
}

// check-repo's check. A tag the repo cannot resolve (treeOf returns undefined) is skipped: a clone
// without tags has nothing to compare. Before the file exists, "not walked yet" is a problem only on a release.
// The tags whose row passed on the files the tag holds now: docs/measures.md checkpoints.tags_walked_green.
export function walkedGreen(options: { text: string; tags: string[]; treeOf: (tag: string) => string | undefined }): number {
  const rows = new Map(parseRows(options.text).map((row) => [row.tag, row]));
  return options.tags.filter((tag) => {
    const row = rows.get(tag);
    const tip = options.treeOf(tag);
    return Boolean(row?.green && tip?.startsWith(row.tree));
  }).length;
}

export const WALK_RUN = "docs/runs/checkpoints.json";

// `measured` is the count in WALK_RUN, which must agree with the rows.
export function checkWalk(options: { text?: string; tags: string[]; treeOf: (tag: string) => string | undefined; release?: boolean; measured?: number }): string[] {
  if (options.text === undefined) return options.release ? [`${WALK_FILE}: not walked yet. Run npm run walk -- --all before a release.`] : [];
  const rows = new Map(parseRows(options.text).map((row) => [row.tag, row.tree]));
  const problems: string[] = [];
  for (const tag of options.tags) {
    const tip = options.treeOf(tag);
    if (!tip) continue;
    const walked = rows.get(tag);
    if (!walked) problems.push(`${WALK_FILE}: ${tag} has no row. Run npm run walk -- ${tag}.`);
    else if (!tip.startsWith(walked)) problems.push(`${WALK_FILE}: the row for ${tag} names ${walked}, the tag holds ${tip.slice(0, walked.length)}. Walk it again.`);
  }
  if (options.measured !== undefined) {
    const green = walkedGreen({ text: options.text, tags: options.tags, treeOf: options.treeOf });
    if (green !== options.measured) problems.push(`${WALK_RUN} says ${options.measured} tags walked green, the rows say ${green}. Run npm run walk -- --all.`);
  }
  return problems;
}

// ---- the walk ----

const SHORT_NAMES = ["ana.rivera@pharma-a.example.com", "chidi.okafor@pharma-b.example.com"];

export function emailOf(user: string): string {
  if (user.includes("@")) return user;
  const found = SHORT_NAMES.find((email) => email.startsWith(`${user.toLowerCase()}.`));
  if (!found) throw new Error(`"${user}" is not a demo user: use an email from the README table`);
  return found;
}

type Seen = { tier: string; sections: string[]; reply: string };

export function questionMisses(want: WalkAsk, seen: Seen, cited: (reply: string) => boolean): string[] {
  const misses: string[] = [];
  if (seen.tier !== want.route) misses.push(`"${want.ask}": route was ${seen.tier}, wanted ${want.route}`);
  if (want.sections.length && !want.sections.some((section) => seen.sections.includes(section))) misses.push(`"${want.ask}": none of ${want.sections.join(", ")} was found (found ${seen.sections.join(", ") || "none"})`);
  if (want.cites && !cited(seen.reply)) misses.push(`"${want.ask}": the answer has no citation (reply: ${JSON.stringify(seen.reply.slice(0, 160))})`);
  return misses;
}

const run = (command: string, args: string[], cwd: string) => execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function waitFor(url: string, child: ChildProcess, seconds: number): Promise<void> {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    if (child.exitCode !== null) throw new Error(`the app stopped at start (exit ${child.exitCode})`);
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(3000) })).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((done) => setTimeout(done, 2000));
  }
  throw new Error(`${url} did not answer within ${seconds} seconds`);
}

const cleanups: Array<() => void> = [];
let cleaning = false;
function cleanUp() {
  if (cleaning) return;
  cleaning = true;
  for (const step of cleanups.splice(0).reverse()) {
    try {
      step();
    } catch {
      // keep going: one failed step must not leave the worktree behind
    }
  }
  cleaning = false;
}

function stopTree(child: ChildProcess) {
  if (child.pid && child.exitCode === null) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
}

// The setup a learner runs on a tag is the one the tag's package.json holds: `npm run setup` arrives
// with lesson 22, and a tag before it starts with `npm ci` and the dev server alone.
export function setupSteps(scripts: Record<string, string>): string[] {
  return scripts.setup ? ["setup"] : [];
}

// Tag N holds nothing of lesson N (scripts/sync-checkpoints.sh), so tag N walks the page of lesson
// N-1, whose code it holds. The first tag has no finished lesson: it is installed and started only.
export function walkedLesson(name: string): string | undefined {
  const number = Number(name.slice(0, 2));
  return number > 0 ? String(number - 1).padStart(2, "0") : undefined;
}
// A learner changes tags inside one clone, so the untracked settings files stay: .env, and
// langfuse/.env with Langfuse's own secrets once the tag runs Langfuse. The walk links the same
// files from the checkout whose Langfuse is running. Without langfuse/.env a tag's setup made new
// secrets and restarted the shared Langfuse with them, so a missing file stops the walk first.
export function settingsLinks(source: string, tagHas: (file: string) => boolean, exists: (file: string) => boolean): string[] {
  const files = tagHas("langfuse/docker-compose.yml") ? [".env", "langfuse/.env"] : [".env"];
  for (const file of files) {
    if (!exists(path.join(source, file))) throw new Error(`no ${file} in ${source}: set WALK_SETTINGS_DIR to the checkout whose Langfuse runs`);
  }
  return files;
}

// The flow capture and the last restore run in this checkout, not in a tag's tree, so it needs the
// same files. A checkout without them borrows the links and gives them back. On 1 Dec 2026 a
// worktree had none, and identity:setup made a new one that the running stack refused.
export function linkSettings(source: string, own: string, files: string[]): () => void {
  const missing = files.find((file) => !existsSync(path.join(own, file)) && !existsSync(path.join(source, file)));
  if (missing) throw new Error(`no ${missing} in ${source}: set WALK_SETTINGS_DIR to the checkout whose Langfuse runs`);
  const links = files.filter((file) => !existsSync(path.join(own, file))).map((file) => {
    const link = path.join(own, file);
    symlinkSync(path.join(source, file), link);
    return link;
  });
  return () => links.forEach((link) => rmSync(link, { force: true }));
}

// The capture asks each canvas question as a signed-in doctor, so it runs from the tag whose app
// has sign-in (lesson 11 adds src/server/auth.ts). An earlier tag is walked without flows.
export function capturesFlows(exists: (file: string) => boolean): boolean {
  return exists("src/server/auth.ts");
}

// The id a row names: a hash of what the walk reads on the tag. That is every file except the docs the
// walk never reads and the manifest, plus the walk and run blocks of the tag's own page. Hashing the whole
// tree made one fixed number in a page stale all 24 rows (issue #157). On 30 Nov 2026 one redrawn picture
// under docs/images/ failed main, and on 2 Dec 2026 one renamed link in a case study did. On 8 Dec 2026 a new
// caption rule in plain-english.ts, a page checker the walk never runs, did the same, so it is listed too, with the rest of the page checks and AGENTS.md.
const UNREAD_FOLDERS = ["docs/learner/", "docs/images/", "case-studies/"];
const UNREAD_FILES = ["README.md", "docs/walkthrough.md", "scripts/lesson-files.json", "scripts/plain-english.ts", "scripts/lesson-shape.ts", "scripts/lesson-tags.ts", "scripts/page-checks.test.ts", "AGENTS.md"];
const UNREAD = (file: string) => UNREAD_FOLDERS.some((folder) => file.startsWith(folder)) || UNREAD_FILES.includes(file);
export function tagTree(tag: string, cwd: string): string | undefined {
  const listed = spawnSync("git", ["ls-tree", "-r", "--full-tree", tag], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) return undefined;
  const files = listed.stdout.split("\n").filter((line) => line && !UNREAD(line.slice(line.indexOf("\t") + 1)));
  const lesson = walkedLesson(tag.replace("checkpoint/", ""));
  const page = lesson && listed.stdout.split("\n").map((line) => line.slice(line.indexOf("\t") + 1)).find((file) => new RegExp(`^docs/learner/${lesson}-[^/]*\\.md$`).test(file));
  const text = page ? execFileSync("git", ["show", `${tag}:${page}`], { cwd, encoding: "utf8" }) : "";
  const { asks, errors } = parseWalk(text);
  const walked = { page, asks, errors: errors.map((error) => error.replace(/line \d+/, "line")), runs: parseRuns(text).map(({ command, quoted }) => ({ command, quoted })) };
  return createHash("sha1").update(`${files.join("\n")}\n${JSON.stringify(walked)}`).digest("hex");
}

// Each tag's setup wrote its own prompts, dataset and index into the one running stack. This
// checkout's measures and release gate read that stack, so its own setup steps run last. The
// platform containers restart first: on 29 Nov 2026 postgres, started while a tag ran, still saw
// an older copy of infra/postgres/init, and bi:setup exited 127 (issue #145). `compose up` keeps
// a container whose settings did not change, so only a restart makes it read the mount again.
export const PLATFORM_PROJECT = "medinfo-platform";
// Every profile: a plain `down` skips the ingest profile, so docling stayed behind on a removed
// network, and on 3 Dec 2026 the next walk of tag 23 could not start it.
export const STACK_DOWN = ["compose", "--env-file", ".env", "-f", "infra/docker-compose.yml", "--profile", "*", "down"];
type Exec = (command: string, args: string[]) => { status: number | null; stdout?: string | null };
export function restoreSharedState(exec: Exec) {
  const listed = exec("docker", ["ps", "-q", "--filter", `label=com.docker.compose.project=${PLATFORM_PROJECT}`]);
  const ids = (listed.stdout ?? "").split("\n").filter(Boolean);
  if (ids.length && exec("docker", ["restart", ...ids]).status !== 0) throw new Error(`docker restart of the ${PLATFORM_PROJECT} containers failed`);
  for (const { script, args } of SHARED_STATE) {
    const done = exec("npm", ["run", "--silent", script, ...(args ? ["--", ...args] : [])]);
    if (done.status !== 0) throw new Error(`npm run ${script} failed in ${ROOT}, so the shared stack still holds an older tag's state`);
  }
}

export async function walkTag(tag: string): Promise<WalkRow> {
  const name = tag.replace("checkpoint/", "");
  const files = tagTree(tag, ROOT);
  if (!files) throw new Error(`${tag} is not a tag in this repo. Run ./scripts/sync-checkpoints.sh first.`);
  const failures: string[] = [];
  const traces: string[] = [];
  let asked = 0;
  let right = 0;
  let ran = 0;
  let ranRight = 0;
  const work = mkdtempSync(path.join(os.tmpdir(), "walk-"));
  const tree = path.join(work, name);
  try {
    cleanups.push(() => {
      spawnSync("git", ["worktree", "remove", "--force", tree], { cwd: ROOT });
      rmSync(work, { recursive: true, force: true });
    });
    run("git", ["worktree", "add", "--detach", tree, tag], ROOT);
    const settings = process.env.WALK_SETTINGS_DIR ?? ROOT;
    for (const file of settingsLinks(settings, (file) => existsSync(path.join(tree, file)), existsSync)) {
      symlinkSync(path.join(settings, file), path.join(tree, file));
    }
    const step = (script: string) => {
      const result = spawnSync("npm", ["run", script], { cwd: tree, encoding: "utf8" });
      if (result.status !== 0) {
        // The row keeps a short reason; the log keeps the step's own output, which names the cause.
        console.error(`${tag}: npm run ${script} output\n${result.stdout}\n${result.stderr}`);
        throw new Error(`npm run ${script} failed: ${(result.stderr || result.stdout).trim().split("\n").slice(-3).join(" ")}`);
      }
    };
    const ci = spawnSync("npm", ["ci"], { cwd: tree, encoding: "utf8" });
    if (ci.status !== 0) throw new Error(`npm ci failed: ${ci.stderr.trim().split("\n").slice(-2).join(" ")}`);
    const scripts = (JSON.parse(readFileSync(path.join(tree, "package.json"), "utf8")).scripts ?? {}) as Record<string, string>;
    for (const script of setupSteps(scripts)) step(script);
    const app = (process.env.APP_URL ?? "http://127.0.0.1:3333").replace(/\/$/, "");
    // The stack (Postgres, Keycloak, OpenFGA) is started only when none runs, and stopped only then.
    if (scripts["infra:up"] && !run("docker", ["compose", "--env-file", ".env", "-f", "infra/docker-compose.yml", "ps", "-q"], tree)) {
      step("infra:up");
      cleanups.push(() => void spawnSync("docker", STACK_DOWN, { cwd: tree }));
    }
    // The app's own output goes to a log that outlives the worktree, so a failed question can be
    // read back: on 28 Nov 2026 tag 21 answered "" and the row could not say why.
    const appLog = path.join(os.tmpdir(), `walk-${name}-app.log`);
    const out = openSync(appLog, "w");
    const child = spawn("npm", ["run", scripts.dev ? "dev" : "start"], { cwd: tree, detached: true, stdio: ["ignore", out, out] });
    cleanups.push(() => {
      if (failures.length) console.error(`${tag}: the app's output is in ${appLog}`);
    });
    cleanups.push(() => stopTree(child));
    await waitFor(`${app}/api/health`, child, 180);

    const lesson = walkedLesson(name);
    const page = lesson && readdirSync(path.join(tree, "docs/learner")).find((file) => file.startsWith(`${lesson}-`) && file.endsWith(".md"));
    const text = page ? readFileSync(path.join(tree, "docs/learner", page), "utf8") : "";
    if (lesson && !page) failures.push(`no lesson page docs/learner/${lesson}-*.md on ${tag}`);

    const { asks, errors } = parseWalk(text);
    failures.push(...errors);
    if (asks.length) {
      // Imported here, not at the top: scripts/sign-in.ts reads .env when it loads.
      const { ask, newThread } = await import("./demo-turns");
      const { parseCitations } = await import("../src/server/citations");
      for (const want of asks) {
        asked++;
        try {
          const { cookie, threadId } = await newThread(emailOf(want.user));
          const seen = await ask(cookie, threadId, want.ask, 0);
          const misses = questionMisses(want, seen, (reply) => parseCitations(reply).length > 0);
          if (misses.length) failures.push(...misses);
          else right++;
        } catch (error) {
          failures.push(`"${want.ask}": ${(error as Error).message}`);
        }
      }
    }

    for (const block of parseRuns(text)) {
      ran++;
      const result = spawnSync("bash", ["-c", block.command], { cwd: tree, encoding: "utf8", timeout: 600_000 });
      const out = `${result.stdout}\n${result.stderr}`;
      const problems = result.status === 0 ? (block.quoted ? compareOutput(block.quoted, out) : []) : [`the block at line ${block.line} exited ${result.status}`];
      if (problems.length) failures.push(`run block at line ${block.line}: ${problems[0]}`);
      else ranRight++;
    }

    if (capturesFlows((file) => existsSync(path.join(tree, file)))) {
      try {
        const { captureFlows } = await import("./flows-capture");
        for (const flow of await captureFlows(name, undefined, ROOT)) if (flow.trace) traces.push(flow.trace);
      } catch (error) {
        failures.push(`flows capture: ${(error as Error).message}`);
      }
    }
  } catch (error) {
    failures.push((error as Error).message);
  } finally {
    cleanUp();
  }
  return { tag, tree: files, date: new Date().toISOString().slice(0, 10), questions: [right, asked], runs: [ranRight, ran], traces, failure: failures[0] ?? "" };
}

async function main() {
  const args = process.argv.slice(2);
  const tags = args.includes("--all") ? syncTags(readFileSync(path.join(ROOT, "scripts/sync-checkpoints.sh"), "utf8")) : args.filter((arg) => !arg.startsWith("--"));
  if (!tags.length) {
    console.error("usage: npm run walk -- checkpoint/NN-name | --all");
    process.exit(2);
  }
  const own = settingsLinks(process.env.WALK_SETTINGS_DIR ?? ROOT, () => true, existsSync);
  const giveBack = linkSettings(process.env.WALK_SETTINGS_DIR ?? ROOT, ROOT, own);
  process.on("exit", giveBack);
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => {
      cleanUp();
      process.exit(130);
    });
  let failed = 0;
  for (const tag of tags) {
    console.log(`walking ${tag}`);
    const row = await walkTag(tag);
    const file = path.join(ROOT, WALK_FILE);
    writeFileSync(file, writeRow(existsSync(file) ? readFileSync(file, "utf8") : undefined, row));
    console.log(formatRow(row));
    if (row.failure) failed++;
  }
  restoreSharedState((command, args) => spawnSync(command, args, { cwd: ROOT, stdio: "inherit", encoding: "utf8" }));
  // The measure is counted over every tag the sync publishes, from the rows just written.
  const all = syncTags(readFileSync(path.join(ROOT, "scripts/sync-checkpoints.sh"), "utf8"));
  const text = readFileSync(path.join(ROOT, WALK_FILE), "utf8");
  const treeOf = (tag: string) => tagTree(tag, ROOT);
  const green = walkedGreen({ text, tags: all, treeOf });
  const record = { measures: { "checkpoints.tags_walked_green": green }, commit: run("git", ["rev-parse", "--short=8", "HEAD"], ROOT), at: new Date().toISOString(), tags: all.length };
  writeFileSync(path.join(ROOT, WALK_RUN), `${JSON.stringify(record, null, 2)}\n`);
  console.log(`${green} of ${all.length} tags walked green; wrote ${WALK_RUN}`);
  process.exitCode = failed ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) void runMain(main, { name: "Checkpoint walk" });
