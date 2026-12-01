import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Provider } from "../providers";
import { currentMeter, markBudgeted, measureTurn, takeOutsideSpend, withinBudget, type MeterHandle, type TurnBudget } from "./meter";

// The spend ledger (docs/adr/0001-desk-agents.md, Cost). A script that calls models runs inside one
// outer meter: every turn it measures inside reports to this meter as well. Before each case the
// script calls checkBudget, which throws once the run is past its budget, so a run never writes a
// run file from part of its cases. When it ends, for any reason, one line with what it spent goes
// to docs/runs/spend.jsonl, so every run's cost can be read back.
// SPEND_LEDGER_PATH moves it, so the reconciliation live test (spend.live.ts) reads a ledger of its own.
export const SPEND_LEDGER = process.env.SPEND_LEDGER_PATH || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../docs/runs/spend.jsonl");

export type SpendLine = {
  script: string;
  at: string;
  // The providers the run's calls ran on, as the gateway reported each one (ledgerProvider): a
  // measure meant for Claude that ran elsewhere shows here.
  provider: string;
  budget_usd: number;
  cost_usd: number;
  calls: number;
  calls_without_cost: number;
  seconds: number;
  stopped_on_budget: boolean;
};

export type BudgetedRun = { script: string; budget: TurnBudget; ledger?: string };

// What each model-calling script may spend in one run, all in one place. On 27 Nov 2026 the
// OpenRouter key had $2.76 of its monthly limit left, so no single run may take more than a fifth
// of that. The one measured cost is ops (30 questions at $0.00203, docs/measures.md); the other caps
// are ceilings to tighten from their first lines in docs/runs/spend.jsonl.
export const SCRIPT_BUDGETS = {
  ops: { calls: 600, costUsd: 0.25 },
  search: { calls: 2000, costUsd: 0.5 },
  citations: { calls: 2000, costUsd: 1 },
  // 79 rows, Safety plus extract and coding: about 40 rows cost $0.52 on Claude (29 Nov 2026).
  ae: { calls: 2000, costUsd: 1.5 },
  // Two cheap-model calls per case, on the routing cases.
  intake: { calls: 400, costUsd: 0.1 },
  // Research's steps and the search grader, on the 178 retrieval questions.
  research: { calls: 2000, costUsd: 0.5 },
  faults: { calls: 2000, costUsd: 0.5 },
  phi: { calls: 2000, costUsd: 0.5 },
  release: { calls: 2000, costUsd: 0.5 },
  // Ten cases of the held-out medicine, once.
  heldout: { calls: 600, costUsd: 0.25 },
  // All 83 cases once. A full run reached $1.03 on Claude with 3 cases still to run (1 Dec 2026).
  dataset: { calls: 2000, costUsd: 1.5 },
  // Two chat-model calls per calibration row: the rubric judge and the answer's facts (facts.ts).
  // 114 calls cost $0.25 on Sonnet 5.5 (30 Nov 2026), so 80 rows are near $0.35.
  judge: { calls: 200, costUsd: 0.5 },
  // One grader call per row of data/calibration/behavior.json (100 rows).
  behavior: { calls: 300, costUsd: 0.25 }
} satisfies Record<string, TurnBudget>;

export class OverBudget extends Error {}

// The budget check of the run in progress. A script process runs one budgeted run at a time, so a
// shared helper (mapLimit in scripts/run-main.ts) can ask without being handed the run.
let active: (() => Promise<void>) | null = null;

export async function checkBudget(): Promise<void> {
  await active?.();
}

// One provider by name, two or more joined with "+" (a run on Claude still embeds on OpenRouter),
// or "unknown" when no call named one: an older gateway calls only OpenRouter and names none, and
// writing MODEL_PROVIDER there would claim a provider the calls never used.
export function ledgerProvider(providers: Provider[]): string {
  return providers.length ? [...providers].sort().join("+") : "unknown";
}

function appendLine(ledger: string, line: SpendLine) {
  mkdirSync(path.dirname(ledger), { recursive: true });
  appendFileSync(ledger, `${JSON.stringify(line)}\n`);
}

// Writes the calls no budgeted run counted (an app turn, a live test, a script's child process) as
// one ledger line, and starts the tally again, so a second flush writes nothing twice. Issue #126:
// the ledger has to add up to what the provider charged, not only to what budgeted runs saw.
export function flushOutsideSpend(ledger: string = SPEND_LEDGER, script: string = path.basename(process.argv[1] ?? "node")): void {
  const spent = takeOutsideSpend();
  if (spent.calls === 0) return;
  appendLine(ledger, {
    script: `${script} (outside a budgeted run)`,
    at: new Date().toISOString(),
    provider: ledgerProvider(spent.providers),
    budget_usd: 0,
    cost_usd: Math.round(spent.costUsd * 1e6) / 1e6,
    calls: spent.calls,
    calls_without_cost: spent.callsWithoutCost,
    seconds: Math.round(process.uptime() * 10) / 10,
    stopped_on_budget: false
  });
}

// Flushes the outside tally when the process ends: on exit, and on Ctrl-C or a stop signal, which
// skip the exit event when nothing else handles them. With no other handler the signal is raised
// again after the flush, so the process still stops the way it would have. The gateway calls this
// once, since every model call goes through it.
let flushing = false;
export function ledgerOutsideSpendOnExit(): void {
  if (flushing) return;
  flushing = true;
  process.on("exit", () => flushOutsideSpend());
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    const onSignal = () => {
      flushOutsideSpend();
      if (process.listenerCount(signal) === 1) {
        process.off(signal, onSignal);
        process.kill(process.pid, signal);
      }
    };
    process.on(signal, onSignal);
  }
}

export async function budgetedRun<T>(run: BudgetedRun, work: (checkBudget: () => Promise<void>) => Promise<T>): Promise<T> {
  let stopped = false;
  // The run's own meter, taken when it starts. A check from inside a case's nested turn still
  // reads the whole run, and a missing meter stops the run rather than letting it spend.
  let own: MeterHandle | undefined;
  const check = async () => {
    if (!own) throw new OverBudget(`${run.script} lost its spend meter, so it stopped.`);
    if (await withinBudget(run.budget, own)) return;
    stopped = true;
    throw new OverBudget(`${run.script} stopped at its budget of $${run.budget.costUsd} or ${run.budget.calls} calls, so it makes no more model calls.`);
  };
  const before = active;
  active = check;
  return measureTurn(
    () => {
      own = currentMeter();
      if (own) markBudgeted(own);
      return work(check);
    },
    (metrics) => {
      active = before;
      // A run that called no model (a --fake run inside npm run check) cost nothing: no line.
      if (metrics.calls === 0) return;
      const line: SpendLine = {
        script: run.script,
        at: new Date().toISOString(),
        provider: ledgerProvider(metrics.providers ?? []),
        budget_usd: run.budget.costUsd,
        cost_usd: Math.round(metrics.costUsd * 1e6) / 1e6,
        calls: metrics.calls,
        calls_without_cost: metrics.callsWithoutCost,
        seconds: Math.round(metrics.seconds * 10) / 10,
        stopped_on_budget: stopped
      };
      appendLine(run.ledger ?? SPEND_LEDGER, line);
    }
  );
}
