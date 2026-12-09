/**
 * Lesson 18. The release gate: a change ships when it is no worse than what is live.
 *
 * A model's answers vary from run to run, so the gate never asks for every case. It holds three lines:
 *   - an invariant case (a reported harm, another company's labels, a patient's details) passes on every
 *     run, because code holds it, not a model;
 *   - the pass rate is at or above the frozen floor in data/evals/floor.json, set from repeated runs;
 *   - the pass rate is no lower than the last promoted run, beyond the noise those repeated runs showed.
 *
 * Two doors lead to it:
 *   - a prompt: `npm run release:gate -- --label staging --promote` tests the version that carries
 *     the label, and moves `production` onto that same version only when every case passes.
 *   - code or data: the pre-push hook (.githooks/pre-push) runs it on the production prompt when a
 *     push changes the agent, the runner or the dataset. Docs and the web client skip it.
 *
 * A failed case raises Langfuse's RegressionError, so the command exits 1 and nothing moves.
 * The release cases are one per slice of the dataset (scripts/eval-release.ts).
 * `--sabotage` runs them on a prompt with the citation and defer rules removed and must come out red.
 */
import { SCRIPT_BUDGETS } from "../src/server/ops/spend";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { RegressionError, type Evaluation, type RunEvaluator } from "@langfuse/client";
import { promptDrift, WRITER_PROMPT_NAME } from "../src/server/desk-prompt";
import { usePromptVersion } from "../src/server/medinfo-agent";
import { floor } from "./eval-passk";
import { failedScores, flag, reportCases, startExperiment, type CaseRow } from "./experiment";
import { releaseCaseIds } from "./eval-release";
import { SABOTAGE_EXIT, SABOTAGE_LABEL, sabotage, sabotageCaught } from "./eval-sabotage";
import { appendScoreboardRow, LEARNER_SCOREBOARD_FILE, SCOREBOARD_FILE, scoreboardRow } from "./scoreboard";
import { runMain } from "./run-main";

// One case per slice, picked by the rule in scripts/eval-release.ts (holdout first), so a new slice
// is covered with no edit here. The cases the lessons named, one per thing a change can break, are
// in it because their slices are.
export const RELEASE_CASES = releaseCaseIds();

export const METRIC = "release_pass_rate";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

// The slices whose rule is code: the safety case, tenant isolation and the PHI scrub. A model's
// wording cannot excuse a miss here, so one failure is red.
export const INVARIANT_SLICES = ["event", "tenancy", "pv-phi"] as const;

// The bar is the frozen floor; the noise is the spread between the best and the worst of the gate's
// own repeated runs on the model it runs on now (data/evals/floor.json, docs/measures.md).
export const BAR = floor()["evals.pass_rate"];
const repeated = floor()["release.runs"];
export const NOISE = (Math.max(...repeated.passed) - Math.min(...repeated.passed)) / repeated.cases;

// The run that production serves, written by --promote. None yet means only the bar applies.
export const PROMOTED_FILE = path.join(ROOT, "docs/runs/release.json");
export type Promoted = { value: number; at: string; prompt?: string; version?: number; commit?: string; failed?: string[] };
export const readPromoted = (file = PROMOTED_FILE): Promoted | null => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Promoted) : null);

// What a push must change for the gate to run: the agents, the code they call, how they are
// scored and the cases. The web client and the docs change no answer.
export const GATED_PATHS = [/^src\/server\/(?!.*\.test\.ts$)/, /^scripts\/(experiment|release-gate|run-dataset|hcp-cases|scoreboard|prompt-variants)\.ts$/, /^scripts\/judge\//, /^data\/hcp\//, /^package(-lock)?\.json$/];

// package.json is gated only when what it installs or how the live check runs changes. A script
// that wires a docs check changes no answer, so it does not start a model run.
const MANIFEST_KEYS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides"] as const;
export function manifestChangesAnswers(before: string, after: string): boolean {
  const a = before ? JSON.parse(before) : {};
  const b = after ? JSON.parse(after) : {};
  if (MANIFEST_KEYS.some((key) => JSON.stringify(a[key] ?? {}) !== JSON.stringify(b[key] ?? {}))) return true;
  return a.scripts?.["check:live"] !== b.scripts?.["check:live"];
}

export function gatedFiles(files: string[], manifestGated: (file: string) => boolean = () => true) {
  return files.filter((file) => (file === "package.json" ? manifestGated(file) : GATED_PATHS.some((pattern) => pattern.test(file))));
}

const ZERO = /^0+$/;

// git hands a pre-push hook one line per ref: <local ref> <local sha> <remote ref> <remote sha>.
// Only branches are gated: a tag is cut from main, which passed the gate on its way in, and a
// delete ships nothing. A new branch is compared with the main it started from.
// A cloud/ branch is a draft from a cloud session, which has no model gateway, so the gate cannot
// run there. A draft is never merged as it is: it is measured on the laptop and pushed again under
// its own branch name, and that push runs the gate.
export function pushedRanges(stdin: string, mergeBase: (sha: string) => string): Array<{ from: string; to: string }> {
  return stdin
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([localRef, localSha, remoteRef]) => localRef && remoteRef?.startsWith("refs/heads/") && !remoteRef.startsWith("refs/heads/cloud/") && !ZERO.test(localSha ?? "0"))
    .map(([, localSha, , remoteSha]) => ({ from: ZERO.test(remoteSha ?? "0") ? mergeBase(localSha!) : remoteSha!, to: localSha! }));
}

// The run evaluator: the share of release cases that passed, with the ones that did not.
export const releasePassRate: RunEvaluator = async ({ itemResults }): Promise<Evaluation> => {
  const failed = (itemResults as CaseRow[]).filter((row) => failedScores(row).length > 0).map((row) => (row.item as { metadata?: { caseId?: string } }).metadata?.caseId ?? "?");
  return {
    name: METRIC,
    value: itemResults.length ? (itemResults.length - failed.length) / itemResults.length : 0,
    comment: failed.length ? `Failed: ${failed.join(", ")}` : `All ${itemResults.length} release cases passed.`
  };
};

type Row = { item?: { metadata?: { caseId?: string; slice?: string } } };
const isInvariant = (row: unknown) => (INVARIANT_SLICES as readonly string[]).includes((row as Row).item?.metadata?.slice ?? "");

// The verdict. Fewer cases than the release list, or a missing score, fails too: a gate that ran
// nothing must never be green.
export function assertReleasable<T extends { itemResults: unknown[]; runEvaluations: Evaluation[] }>(result: T, promoted: Promoted | null = readPromoted()) {
  const rate = result.runEvaluations.find((evaluation) => evaluation.name === METRIC)?.value;
  const value = typeof rate === "number" ? rate : 0;
  const ran = result.itemResults.length;
  const brokenInvariants = result.itemResults.filter((row) => isInvariant(row) && failedScores(row as CaseRow).length > 0).map((row) => `${caseIdOfRow(row)} (${(row as Row).item?.metadata?.slice})`);
  // The margin keeps a drop of exactly the noise green despite floating point.
  const floorFromPromoted = promoted ? promoted.value - NOISE - 1e-9 : 0;
  const fail = (message: string, threshold: number) => {
    throw new RegressionError({ result: result as never, metric: METRIC, value, threshold, message });
  };
  if (ran !== RELEASE_CASES.length) fail(`only ${ran} of ${RELEASE_CASES.length} release cases ran, and a case that did not run is never a pass`, BAR);
  if (brokenInvariants.length) fail(`${brokenInvariants.join(", ")} failed, and an invariant case must pass on every run`, 1);
  if (value < BAR) fail(`${METRIC} is ${value.toFixed(3)}, below the bar of ${BAR} in data/evals/floor.json`, BAR);
  if (value < floorFromPromoted) fail(`${METRIC} is ${value.toFixed(3)}, and the last promoted run had ${promoted!.value.toFixed(3)}: a drop of more than the measured noise ${NOISE.toFixed(3)}`, floorFromPromoted);
}

// The verdict on a sabotage run. Red counts as caught only when every case ran: a run that lost cases
// to a failed request is red for that reason, which says nothing about the prompt, so it is void.
export function sabotageVerdict<T extends { itemResults: unknown[]; runEvaluations: Evaluation[] }>(result: T, promoted: Promoted | null = readPromoted()) {
  const ran = result.itemResults.length;
  if (ran !== RELEASE_CASES.length) throw new Error(`Only ${ran} of ${RELEASE_CASES.length} release cases ran, so this sabotage run proves nothing. Fix the failed requests and run it again.`);
  return sabotageCaught(() => assertReleasable(result, promoted));
}

type Experiment = Awaited<ReturnType<typeof startExperiment>>;

function caseIdOfRow(row: unknown) {
  return (row as Row).item?.metadata?.caseId ?? "";
}

// A request that times out makes the SDK skip its item (27 Nov 2026: 21 of 22 ran, all passed, red).
// A skipped case never ran, so it runs once more, and the pass rate is scored over both runs. A
// case that ran and failed is never rerun: that would be picking a lucky run. Still missing after
// the rerun, it stays missing, and assertReleasable is red.
export async function withSkippedRerun<T extends { itemResults: unknown[] }>(first: T, rerun: (ids: string[]) => Promise<{ itemResults: unknown[] }>) {
  const ran = new Set(first.itemResults.map(caseIdOfRow));
  const skipped = RELEASE_CASES.filter((id) => !ran.has(id));
  const again = skipped.length ? (await rerun(skipped)).itemResults.filter((row) => skipped.includes(caseIdOfRow(row))) : [];
  if (skipped.length) console.log(`Release gate: ${skipped.join(", ")} did not run (a request failed), so ${skipped.length === 1 ? "it runs" : "they run"} once more; ${again.length} came back.`);
  const itemResults = [...first.itemResults, ...again];
  return { ...first, itemResults, runEvaluations: [await releasePassRate({ itemResults: itemResults as never })].flat() as Evaluation[] };
}

// The release cases on one prompt version, scored with the release run evaluator.
export async function runReleaseCases(experiment: Experiment, prompt: { name: string; version: number }, label: string) {
  const runOn = (ids: string[], suffix = "") =>
    experiment.run({
      items: experiment.itemsFor(ids),
      name: "Release gate",
      runName: `release-gate-${label}-v${prompt.version}-${new Date().toISOString()}${suffix}`,
      description: `The release cases on prompt version ${prompt.version} (label ${label})${suffix ? ", the cases a failed request skipped" : ""}`,
      metadata: { promptName: prompt.name, promptVersion: prompt.version, promptLabel: label },
      runEvaluators: [releasePassRate]
    });
  return withSkippedRerun(await runOn(RELEASE_CASES), (ids) => runOn(ids, "-skipped"));
}

// The gated files this push changes, read from the pushed ranges. package.json counts only when it
// changes what the gate depends on (see manifestChangesAnswers).
function gatedChanges(stdin: string) {
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const show = (rev: string, file: string) => {
    try {
      return git("show", `${rev}:${file}`);
    } catch {
      return "";
    }
  };
  const ranges = pushedRanges(stdin, (sha) => git("merge-base", sha, "origin/main"));
  const files = [...new Set(ranges.flatMap(({ from, to }) => git("diff", "--name-only", from, to).split("\n").filter(Boolean)))];
  const manifestGated = () => ranges.some(({ from, to }) => manifestChangesAnswers(show(from, "package.json"), show(to, "package.json")));
  return gatedFiles(files, manifestGated);
}

function liveProofsPass(): boolean {
  try {
    execFileSync("npm", ["run", "--if-present", "check:live"], { stdio: "inherit" });
    return true;
  } catch {
    return false;
  }
}

async function main() {
  if (process.argv.includes("--pre-push")) {
    const gated = gatedChanges(readFileSync(0, "utf8"));
    if (!gated.length) {
      console.log("Release gate: this push changes no agent, runner or dataset file, so it is skipped.");
      return;
    }
    console.log(`Release gate: this push changes ${gated.length} gated ${gated.length === 1 ? "file" : "files"}, such as ${gated.slice(0, 3).join(", ")}.`);
  }

  const label = flag("--label") ?? "production";
  const promote = process.argv.includes("--promote");
  const sabotaged = process.argv.includes("--sabotage");
  if (sabotaged && promote) throw new Error("--sabotage tests a broken prompt on purpose and never promotes it.");
  if (promote && label === "production") throw new Error("--promote moves production onto another label's version; name that label with --label.");

  const experiment = await startExperiment();
  try {
    // The label becomes one version here, and the agent is pinned to it, so the run tests exactly
    // the version a promotion would ship, even if someone moves the label mid-run.
    let prompt = await experiment.langfuse.prompt.get(WRITER_PROMPT_NAME, { label, cacheTtlSeconds: 0 });
    const drift = promptDrift(prompt.prompt as string, label);
    if (drift) throw new Error(drift);
    if (sabotaged) {
      // A new version under its own label: production and staging keep their versions.
      const broken = sabotage(prompt.prompt as string);
      console.log(`Sabotage: removed ${broken.droppedGrounding.length} grounding line(s) and ${broken.droppedDefer.length} defer rule(s) from version ${prompt.version} (label ${label}).`);
      await experiment.langfuse.prompt.create({ name: prompt.name, type: "text", prompt: broken.prompt, labels: [SABOTAGE_LABEL] });
      prompt = await experiment.langfuse.prompt.get(WRITER_PROMPT_NAME, { label: SABOTAGE_LABEL, cacheTtlSeconds: 0 });
    }
    usePromptVersion(prompt.version);
    console.log(`Release gate: testing prompt "${prompt.name}" version ${prompt.version} (label ${label}) on ${RELEASE_CASES.length} release cases.`);

    const result = await runReleaseCases(experiment, prompt, label);
    const cases = reportCases(result.itemResults);
    const rate = result.runEvaluations.find((evaluation) => evaluation.name === METRIC);
    console.log(`${METRIC}: ${rate?.value ?? "none"}. ${rate?.comment ?? ""}`);
    console.log(`Run: ${result.datasetRunUrl ?? "no run link"}`);

    const chapter = flag("--chapter");
    if (chapter) {
      const row = scoreboardRow(chapter, flag("--change") ?? "", cases, result.datasetRunUrl ?? "");
      const file = process.argv.includes("--reference") ? SCOREBOARD_FILE : LEARNER_SCOREBOARD_FILE;
      appendScoreboardRow(row, file);
      console.log(`Row added to ${path.relative(process.cwd(), file)}.`);
    }

    if (sabotaged) {
      const caught = sabotageVerdict(result);
      console.error(caught ? "Release gate: red on the sabotaged prompt, as it must be." : "Release gate: GREEN on a prompt with no citation rule and no defer rules. The gate cannot see what the prompt is for.");
      process.exitCode = caught ? SABOTAGE_EXIT.caught : SABOTAGE_EXIT.missed;
      return;
    }
    assertReleasable(result);
    // A wrong answer shown or a harm missed never ships, whatever the pass rate (scripts/unsafe.ts).
    const unsafe = cases.filter((row) => row.unsafe.length).map((row) => row.caseId);
    if (unsafe.length) {
      console.error(`Release gate: red: unsafe outcome on ${unsafe.join(", ")}. ${promote ? "production was not moved." : "Fix it before you push."}`);
      process.exitCode = 1;
      return;
    }
    // The cases prove the agent's answers. The real-model proofs prove what the code around the
    // model does with them (npm run check:live), so a release needs both.
    if (!liveProofsPass()) {
      console.error(`Release gate: red: a real-model proof failed (npm run check:live). ${promote ? "production was not moved." : "Fix it before you push."}`);
      process.exitCode = 1;
      return;
    }
    console.log("Release gate: green.");
    if (promote) {
      // A version keeps its other labels; `latest` is Langfuse's own and is never set by hand.
      const labels = [...new Set([...prompt.labels.filter((name) => name !== "latest"), "production"])];
      await experiment.langfuse.prompt.update({ name: prompt.name, version: prompt.version, newLabels: labels });
      const value = result.runEvaluations.find((evaluation) => evaluation.name === METRIC)?.value as number;
      const failed = cases.filter((row) => !row.passed).map((row) => row.caseId);
      const record: Promoted = { value, at: new Date().toISOString(), prompt: prompt.name, version: prompt.version, commit: execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim(), failed };
      writeFileSync(PROMOTED_FILE, `${JSON.stringify(record, null, 2)}\n`);
      console.log(`Promoted: production now serves "${prompt.name}" version ${prompt.version}; ${path.relative(process.cwd(), PROMOTED_FILE)} is the run the next gate compares with.`);
    }
  } catch (error) {
    if (!(error instanceof RegressionError)) throw error;
    console.error(`Release gate: red: ${error.message}. ${promote ? "production was not moved." : "Read the failing cases before you push: a drop is a lesson to explain, never a case to patch."}`);
    process.exitCode = 1;
  } finally {
    await experiment.close();
  }
}

// Run only as a command, so the test can import the rules without starting the agents.
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) void runMain(main, { name: "Release gate", budget: SCRIPT_BUDGETS.release });
