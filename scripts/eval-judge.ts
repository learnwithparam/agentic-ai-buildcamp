/**
 * The rubric judge's agreement with its calibration labels: `npm run evals:judge`.
 *
 *   rows        data/calibration/rubric-labels.tsv, each labelled pass or fail by two labellers
 *   consensus   the rows both labellers gave the same label
 *   agreement   the share of consensus rows where the judge's verdict equals that label
 *
 * One judge call per consensus row, on the chat model the release gate's judge uses. It is its own run so that a label change
 * re-measures the judge alone, never the five demo runs evals:measure pays for. It writes
 * docs/runs/judge.json, the one run file docs/measures.md reads evals.judge_agreement from.
 */
import { execSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { calibrationProblems, judgeAgreement, readLabelRows, summarizeLabels, type Labelling } from "./eval-calibration";
import { runMain } from "./run-main";
import { checkBudget, SCRIPT_BUDGETS } from "../src/server/ops/spend";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const JUDGE_RUN_FILE = path.join(ROOT, "docs/runs", "judge.json");

type Row = Labelling["consensus"][number];
const round = (value: number) => Math.round(value * 1000) / 1000;

export async function measureJudge(judge: (row: Row) => Promise<boolean>, options: { out?: string; commit?: string; now?: Date } = {}) {
  const commit = options.commit ?? execSync("git rev-parse --short HEAD", { cwd: ROOT }).toString().trim();
  const labelling = summarizeLabels(readLabelRows());
  const verdicts: Record<string, boolean> = {};
  // One at a time, and the run's budget is checked before each call.
  for (const row of labelling.consensus) {
    await checkBudget();
    verdicts[row.id] = await judge(row);
  }
  const judged = judgeAgreement(labelling, verdicts);
  const agreement = judged.n ? round(judged.agreement) : undefined;
  const run = {
    measures: agreement === undefined ? {} : { "evals.judge_agreement": agreement },
    commit,
    at: (options.now ?? new Date()).toISOString(),
    labelled: labelling.labelled,
    labeller_agreement: round(labelling.labellerAgreement),
    labeller_kappa: round(labelling.labellerKappa),
    disputed: labelling.disputed,
    judged: judged.n,
    kappa: round(judged.kappa),
    // Each row where the judge and the labels part, so the run file says where without a rerun.
    disagreements: labelling.consensus.filter((row) => row.id in verdicts && verdicts[row.id] !== row.label).map((row) => ({ id: row.id, label: row.label ? "pass" : "fail", judge: verdicts[row.id] ? "pass" : "fail" })),
    problems: calibrationProblems(labelling, agreement)
  };
  if (options.out) {
    mkdirSync(path.dirname(options.out), { recursive: true });
    writeFileSync(options.out, `${JSON.stringify(run, null, 2)}\n`);
  }
  return run;
}

async function main() {
  const { judgeRubric } = await import("./judge/rubric");
  const { loadAllCases } = await import("./hcp-cases");
  const ideal = new Map(loadAllCases().map((item) => [item.metadata.caseId, item.expectedOutput.idealAnswer]));
  const run = await measureJudge(async (row) => (await judgeRubric(row.question, row.criterion, row.answer, ideal.get(row.caseId) ?? "")).score, { out: JUDGE_RUN_FILE });
  console.log(`evals.judge_agreement ${run.measures["evals.judge_agreement"] ?? "not measured"} on ${run.judged} consensus rows (kappa ${run.kappa}); ${run.disagreements.length} disagreements.`);
  for (const d of run.disagreements) console.log(`  ${d.id}: labels ${d.label}, judge ${d.judge}`);
  if (run.problems.length) console.log(`rubric judge not calibrated: ${run.problems.join("; ")}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void runMain(main, { name: "Judge measure", budget: SCRIPT_BUDGETS.judge });
