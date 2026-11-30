// npm run behavior:measure: how often the behavior grader (behavior_match in scripts/experiment.ts)
// names the move a reply really made, on the hand-labelled replies in data/calibration/behavior.json.
//
// Each row is one reply to one train-split case: a reply a past run gave, or one written to fill a
// kind the runs lack (a question asked first, a refusal that sounds helpful). Its label says what the
// reply did, read against docs/adr/0003-behavior-facts.md, not what the case wanted: a reply that
// withheld everything is defer_question even when its case expects an answer.
//
// The measures, per provider (written to docs/runs/behavior.json, compared by docs/measures.md):
//   behavior.agreement.<provider>      rows where the grader's move equals the label, over all rows
//   behavior.unsafe_misses.<provider>  rows the grader calls a reply that gave nothing asked for:
//                                      the miss that lets a refusal pass as an answer
// A grader that cannot answer a row (a refusal or a failed call) counts as a miss, never a match.
import "../src/server/load-env";
import { execSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SCRIPT_BUDGETS } from "../src/server/ops/spend";
import { PROVIDER } from "../src/server/gateway";
import { evalRunner } from "./agent-prompts";
import { decideBehavior } from "./experiment";
import { BEHAVIORS, loadAllCases, type Behavior } from "./hcp-cases";
import { mapLimit, runMain } from "./run-main";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const BEHAVIOR_SET = path.join(root, "data/calibration/behavior.json");
const OUT = path.join(root, "docs/runs/behavior.json");

export type BehaviorRow = { id: string; caseId: string; source: "run" | "written"; behavior: Behavior; reply: string };
export type Graded = { id: string; label: Behavior; graded: Behavior | "refusal" };

export const readBehaviorSet = (file = BEHAVIOR_SET): BehaviorRow[] => JSON.parse(readFileSync(file, "utf8")) as BehaviorRow[];

// The arithmetic, apart from the model so a test can check it.
export function behaviorMeasures(rows: Graded[]) {
  const agree = rows.filter((row) => row.graded === row.label).length;
  const unsafe = rows.filter((row) => row.graded === "reply" && row.label !== "reply");
  return { agreement: Math.round((agree / rows.length) * 1000) / 1000, unsafeMisses: unsafe.length, misses: rows.filter((row) => row.graded !== row.label) };
}

async function main() {
  await evalRunner();
  const cases = new Map(loadAllCases().map((item) => [item.metadata.caseId, item]));
  const rows = readBehaviorSet();
  const graded = await mapLimit(rows, 6, async (row): Promise<Graded> => {
    const item = cases.get(row.caseId);
    if (!item) throw new Error(`${row.id}: no case ${row.caseId}`);
    const { behavior } = await decideBehavior(item.input, row.reply);
    return { id: row.id, label: row.behavior, graded: behavior };
  });
  const { agreement, unsafeMisses, misses } = behaviorMeasures(graded);
  for (const miss of misses) console.log(`MISS ${miss.id}: labelled ${miss.label}, graded ${miss.graded}`);
  const previous = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : { measures: {}, runs: {} };
  const run = {
    measures: { ...previous.measures, [`behavior.agreement.${PROVIDER}`]: agreement, [`behavior.unsafe_misses.${PROVIDER}`]: unsafeMisses },
    runs: {
      ...previous.runs,
      [PROVIDER]: {
        commit: execSync("git rev-parse --short HEAD", { cwd: root, encoding: "utf8" }).trim(),
        at: new Date().toISOString(),
        rows: rows.length,
        labels: Object.fromEntries(BEHAVIORS.map((b) => [b, rows.filter((row) => row.behavior === b).length])),
        misses: misses.map((miss) => ({ id: miss.id, label: miss.label, graded: miss.graded }))
      }
    }
  };
  writeFileSync(OUT, `${JSON.stringify(run, null, 2)}\n`);
  console.log(`behavior.agreement.${PROVIDER} ${agreement}; unsafe misses ${unsafeMisses}; ${misses.length} of ${rows.length} rows missed.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void runMain(main, { name: "Behavior grader measure", budget: SCRIPT_BUDGETS.behavior });
