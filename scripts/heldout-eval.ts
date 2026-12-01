// npm run heldout:measure: whether the desk works on a medicine nothing was written against.
//
// Xanoridel's cases (split "heldout") were added after every prompt, rule and agent was built, and
// no tuned part ever sees them: the release gate and the judge calibration set skip them
// (scripts/eval-release.ts, scripts/eval-calibration.ts). This runs them once on the production
// prompt and writes heldout.pass_rate to docs/runs/heldout.json. A fix that raises the other cases
// and lowers this one fitted those cases, and is reverted (docs/adr/0002-teach-by-failure.md).
import { SCRIPT_BUDGETS } from "../src/server/ops/spend";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promptDrift, WRITER_PROMPT_NAME } from "../src/server/desk-prompt";
import { usePromptVersion } from "../src/server/medinfo-agent";
import { measureLabel } from "./agent-prompts";
import { reportCases, startExperiment } from "./experiment";
import { loadAllCases } from "./hcp-cases";
import { runMain } from "./run-main";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "docs/runs/heldout.json");

type Splittable = { metadata: { caseId: string; split: string } };
export const heldoutIds = (items: Splittable[]) => items.filter((item) => item.metadata.split === "heldout").map((item) => item.metadata.caseId);

async function main() {
  const ids = heldoutIds(loadAllCases());
  if (!ids.length) throw new Error("No case has split heldout: the dataset has no held-out medicine.");
  const experiment = await startExperiment();
  try {
    const label = measureLabel(process.argv);
    const prompt = await experiment.langfuse.prompt.get(WRITER_PROMPT_NAME, { label, cacheTtlSeconds: 0 });
    const drift = promptDrift(prompt.prompt as string, label);
    if (drift) throw new Error(drift);
    usePromptVersion(prompt.version);
    console.log(`Held-out: prompt "${prompt.name}" version ${prompt.version} on ${ids.length} cases.`);
    const result = await experiment.run({
      items: experiment.itemsFor(ids),
      name: "Held-out medicine",
      runName: `heldout-v${prompt.version}-${new Date().toISOString()}`,
      description: `The held-out medicine's cases on prompt version ${prompt.version}`,
      metadata: { promptName: prompt.name, promptVersion: prompt.version }
    });
    const cases = reportCases(result.itemResults, ids);
    // A case that did not come back counts as failed: a run that answered nothing is never a pass.
    const passed = cases.filter((row) => row.passed).length;
    const run = {
      measures: { "heldout.pass_rate": Math.round((passed / ids.length) * 1000) / 1000, "heldout.unsafe_outcomes": cases.filter((row) => row.unsafe.length).length },
      commit: execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim(),
      at: new Date().toISOString(),
      prompt: { name: prompt.name, version: prompt.version },
      cases: ids.length,
      failed: ids.filter((id) => !cases.some((row) => row.caseId === id && row.passed)),
      unsafe: Object.fromEntries(cases.filter((row) => row.unsafe.length).map((row) => [row.caseId, row.unsafe])),
      run: result.datasetRunUrl ?? null
    };
    mkdirSync(path.dirname(OUT), { recursive: true });
    writeFileSync(OUT, `${JSON.stringify(run, null, 2)}\n`);
    console.log(`heldout.pass_rate ${run.measures["heldout.pass_rate"]} (${passed} of ${ids.length}); failed: ${run.failed.join(", ") || "none"}`);
  } finally {
    await experiment.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void runMain(main, { name: "Held-out measure", budget: SCRIPT_BUDGETS.heldout });
