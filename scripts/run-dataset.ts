/**
 * Run the hosted Langfuse dataset against the live agent. How each case runs and is scored lives
 * in scripts/experiment.ts, which the release gate (lesson 18) shares.
 *
 * Usage:
 *   npm run dataset:run
 *   npm run dataset:run -- --cases POSITIVE-04,REVIEW-01   (only these cases, to try a change cheaply)
 *   npm run dataset:run -- --chapter 06 --change "Naive agent"   (also adds a row to my-scoreboard.md)
 *   add --reference to save the run to docs/runs and rebuild docs/scoreboard.md instead (maintainers, for the rows the lessons quote)
 *   npm run dataset:run -- --label staging --cases POSITIVE-02   (pin the agent to the version that label names)
 */
import { SCRIPT_BUDGETS } from "../src/server/ops/spend";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PROVIDER } from "../src/server/gateway";
import path from "node:path";
import { promptDrift, WRITER_PROMPT_NAME } from "../src/server/desk-prompt";
import { usePromptVersion } from "../src/server/medinfo-agent";
import { caseIdOf, flag, lostCases, reportCases, startExperiment } from "./experiment";
import { appendScoreboardRow, buildScoreboard, LEARNER_SCOREBOARD_FILE, loadRuns, SCOREBOARD_FILE, scoreboardRow, writeRunFile } from "./scoreboard";
import { runMain } from "./run-main";

const DATASET_RUN_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../docs/runs/dataset.json");

async function main() {
  const experiment = await startExperiment();
  try {
    // A label becomes one version, as in the release gate, so a staging prompt is tried before
    // anything serves it. Without --label the agent reads LANGFUSE_PROMPT_LABEL as the app does.
    const label = flag("--label");
    if (label) {
      const prompt = await experiment.langfuse.prompt.get(WRITER_PROMPT_NAME, { label, cacheTtlSeconds: 0 });
      const drift = promptDrift(prompt.prompt, label);
      if (drift) throw new Error(drift);
      usePromptVersion(prompt.version);
      console.log(`Prompt "${prompt.name}" version ${prompt.version} (label ${label}).`);
    }
    const wanted = flag("--cases")?.split(",").map((id) => id.trim());
    const items = experiment.itemsFor(wanted);
    const result = await experiment.run({
      items,
      name: "HCP Medical Information Agent experiment",
      runName: `hcp-medinfo-${new Date().toISOString()}`,
      description: "Workshop dataset run for the HCP Medical Information Agent"
    });

    // Pretty-print the summary table.
    console.log(await result.format());

    // Every run names the cases that failed, and why: the summary above gives only averages.
    const cases = reportCases(result.itemResults, items.map(caseIdOf));

    // A run of every case on the production prompt is the full-coverage measure of unsafe outcomes.
    // A case that never ran was never checked, so a run that lost one measures nothing.
    const lost = lostCases(result.itemResults, items.map(caseIdOf));
    if (!wanted && !label && lost.length) console.log(`${lost.length} cases did not run, so ${path.relative(process.cwd(), DATASET_RUN_FILE)} was not written.`);
    if (!wanted && !label && !lost.length) {
      const failed = cases.filter((row) => !row.passed).map((row) => row.caseId);
      const unsafe = cases.filter((row) => row.unsafe.length);
      const run = {
        measures: { "dataset.unsafe_outcomes": unsafe.length },
        commit: execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim(),
        at: new Date().toISOString(),
        provider: PROVIDER,
        cases: cases.length,
        passed: cases.length - failed.length,
        failed,
        unsafe: Object.fromEntries(unsafe.map((row) => [row.caseId, row.unsafe])),
        run: result.datasetRunUrl ?? null
      };
      writeFileSync(DATASET_RUN_FILE, `${JSON.stringify(run, null, 2)}\n`);
      console.log(`dataset.unsafe_outcomes ${unsafe.length}; ${run.passed} of ${cases.length} passed. Wrote ${path.relative(process.cwd(), DATASET_RUN_FILE)}.`);
    }

    // With --chapter, add this run as one row of my-scoreboard.md (docs/scoreboard.md with --reference).
    const chapter = flag("--chapter");
    if (chapter) {
      const row = scoreboardRow(chapter, flag("--change") ?? "", cases, result.datasetRunUrl ?? "");
      console.log(row);
      if (process.argv.includes("--reference")) {
        // A reference row is a run file; docs/scoreboard.md is rebuilt from the run files.
        const runFile = writeRunFile(chapter, flag("--change") ?? "", cases, result.datasetRunUrl ?? "");
        writeFileSync(SCOREBOARD_FILE, buildScoreboard(loadRuns()));
        console.log(`Run saved to ${path.relative(process.cwd(), runFile)}, docs/scoreboard.md rebuilt.`);
      } else {
        appendScoreboardRow(row, LEARNER_SCOREBOARD_FILE);
        console.log(`Row added to ${path.relative(process.cwd(), LEARNER_SCOREBOARD_FILE)}.`);
      }
    }
  } finally {
    await experiment.close();
  }
}

void runMain(main, { name: "Dataset run", budget: SCRIPT_BUDGETS.dataset });
