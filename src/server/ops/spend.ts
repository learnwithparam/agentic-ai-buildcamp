import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { currentMeter, measureTurn, withinBudget, type MeterHandle, type TurnBudget } from "./meter";

// The spend ledger (docs/adr/0001-desk-agents.md, Cost). A script that calls models runs inside one
// outer meter: every turn it measures inside reports to this meter as well. Before each case the
// script calls checkBudget, which throws once the run is past its budget, so a run never writes a
// run file from part of its cases. When it ends, for any reason, one line with what it spent goes
// to docs/runs/spend.jsonl, so every run's cost can be read back.
export const SPEND_LEDGER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../docs/runs/spend.jsonl");

export type SpendLine = {
  script: string;
  at: string;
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
  citations: { calls: 2000, costUsd: 0.5 },
  ae: { calls: 2000, costUsd: 0.5 },
  // Two cheap-model calls per case, on the routing cases.
  intake: { calls: 400, costUsd: 0.1 },
  // Research's steps and the search grader, on the 178 retrieval questions.
  research: { calls: 2000, costUsd: 0.5 },
  faults: { calls: 2000, costUsd: 0.5 },
  phi: { calls: 2000, costUsd: 0.5 },
  release: { calls: 2000, costUsd: 0.5 },
  // Ten cases of the held-out medicine, once.
  heldout: { calls: 600, costUsd: 0.25 },
  dataset: { calls: 2000, costUsd: 0.5 }
} satisfies Record<string, TurnBudget>;

export class OverBudget extends Error {}

// The budget check of the run in progress. A script process runs one budgeted run at a time, so a
// shared helper (mapLimit in scripts/run-main.ts) can ask without being handed the run.
let active: (() => Promise<void>) | null = null;

export async function checkBudget(): Promise<void> {
  await active?.();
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
    throw new OverBudget(`${run.script} stopped at its budget of $${run.budget.costUsd} or ${run.budget.calls} calls, so it wrote no run file.`);
  };
  const before = active;
  active = check;
  return measureTurn(
    () => {
      own = currentMeter();
      return work(check);
    },
    (metrics) => {
      active = before;
      // A run that called no model (a --fake run inside npm run check) cost nothing: no line.
      if (metrics.calls === 0) return;
      const line: SpendLine = {
        script: run.script,
        at: new Date().toISOString(),
        budget_usd: run.budget.costUsd,
        cost_usd: Math.round(metrics.costUsd * 1e6) / 1e6,
        calls: metrics.calls,
        calls_without_cost: metrics.callsWithoutCost,
        seconds: Math.round(metrics.seconds * 10) / 10,
        stopped_on_budget: stopped
      };
      const ledger = run.ledger ?? SPEND_LEDGER;
      mkdirSync(path.dirname(ledger), { recursive: true });
      appendFileSync(ledger, `${JSON.stringify(line)}\n`);    }
  );
}
