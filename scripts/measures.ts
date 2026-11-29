/**
 * The measures: every number the desk must reach, each against a bar from a real tool.
 *
 * docs/measures.md holds one table row per measure. A row names its target (">= 0.95", "= 0")
 * and, once a real run has produced it, the measured value and the run file in docs/runs/.
 *
 * - check-repo calls checkMeasures(): a row with a value must match its run file and meet its target,
 *   or be marked red ("0.91 red"): a score below its bar is shown and explained, never patched up
 *   (docs/adr/0002-agents-that-decide.md). A red row needs a "## " section in docs/measures.md that
 *   names the measure in backticks and the issue tracking it (#141). A red mark on a row that meets its
 *   target is stale.
 * - The release step (sync-checkpoints.sh before the tag push) calls checkMeasures({ release: true }),
 *   which also fails on any row still "pending". Nothing ships unmeasured. A red row ships as it is,
 *   explained: rerunning a model-graded measure until it passes would only hide the miss.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runMain } from "./run-main";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const MEASURES_FILE = path.join(ROOT, "docs/measures.md");
const HEADER = "| Part | Measure | Bar | Target | Measured | Run |";

export type Row = { part: string; measure: string; target: string; measured: string; run: string };

export function parseRows(text: string): Row[] {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.trim() === HEADER);
  if (start < 0) return [];
  const rows: Row[] = [];
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith("|")) break;
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
    rows.push({ part: cells[0], measure: cells[1], target: cells[3], measured: cells[4], run: cells[5] });
  }
  return rows;
}

const TARGET = /^(>=|<=|=)\s*(\d+(?:\.\d+)?)$/;

export function meets(target: string, value: number): boolean {
  const [, op, raw] = TARGET.exec(target) ?? [];
  const bound = Number(raw);
  if (op === ">=") return value >= bound;
  if (op === "<=") return value <= bound;
  return value === bound;
}

// A run file is the JSON a measure script writes: { "measures": { "<measure>": <number> }, "commit": "...", "at": "..." }.
// The link is read as Markdown reads it, from docs/ where measures.md sits, so it also opens on GitHub.
function runValue(runPath: string, measure: string, root: string): number | undefined {
  const file = path.join(root, "docs", runPath);
  if (!existsSync(file)) return undefined;
  const value = JSON.parse(readFileSync(file, "utf8")).measures?.[measure];
  return typeof value === "number" ? value : undefined;
}

export function checkMeasures(options: { release?: boolean; text?: string; root?: string } = {}): string[] {
  const root = options.root ?? ROOT;
  const text = options.text ?? readFileSync(MEASURES_FILE, "utf8");
  const rows = parseRows(text);
  if (rows.length === 0) return [`docs/measures.md: no table with the header "${HEADER}".`];
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const where = `docs/measures.md "${row.measure}"`;
    if (seen.has(row.measure)) problems.push(`${where}: listed twice.`);
    seen.add(row.measure);
    if (!TARGET.test(row.target)) problems.push(`${where}: target "${row.target}" is not ">= n", "<= n" or "= n".`);
    if (row.measured === "pending") {
      if (options.release) problems.push(`${where}: still pending. Run its measure before a release.`);
      continue;
    }
    const red = / red$/.test(row.measured);
    const value = Number(row.measured.replace(/ red$/, ""));
    if (row.measured === "" || Number.isNaN(value)) {
      problems.push(`${where}: measured "${row.measured}" is not a number or "pending".`);
      continue;
    }
    const link = /\]\(([^)]+)\)/.exec(row.run)?.[1];
    if (!link) {
      problems.push(`${where}: has a value but no run file link.`);
      continue;
    }
    const fromRun = runValue(link, row.measure, root);
    if (fromRun === undefined) problems.push(`${where}: ${link} does not hold a number for this measure.`);
    else if (fromRun !== value) problems.push(`${where}: the page says ${value}, ${link} says ${fromRun}.`);
    const met = meets(row.target, value);
    if (red && met) problems.push(`${where}: marked red but meets its target ${row.target}; remove the mark.`);
    else if (red && !explained(text, row.measure)) problems.push(`${where}: red with no section that names it. Add a "## " section to docs/measures.md that names \`${row.measure}\` and the issue tracking it (#N).`);
    else if (!red && !met) problems.push(`${where}: ${value} misses the target ${row.target}. Mark it "${value} red" and explain it on its lesson page, or fix the cause.`);
  }
  return problems;
}

// A section of docs/measures.md that names the measure in backticks and an issue by number.
function explained(text: string, measure: string): boolean {
  return text.split(/^## /m).slice(1).some((section) => section.includes(`\`${measure}\``) && /#\d+/.test(section));
}

function main() {
  const problems = checkMeasures({ release: process.argv.includes("--release") });
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  console.log("measures: every measured row matches its run file and meets its target");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) void runMain(main, { name: "Measures check" });
