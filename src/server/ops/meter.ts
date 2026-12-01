import { AsyncLocalStorage } from "node:async_hooks";
import type { Provider } from "../providers";

// What one turn cost and how it went, read from the model calls it made. The gateway
// (src/server/gateway.ts) reports each call here while a turn runs; outside a turn it does nothing.
// Cost is OpenRouter's own number, or Claude's tokens times Langfuse's price for the model; never a
// price table kept in this repo.
export type TurnMetrics = {
  seconds: number;
  calls: number;
  costUsd: number;
  // Calls whose answer had no cost in it. Cost is a lower bound unless this is 0.
  callsWithoutCost: number;
  // Calls that asked for structured output (a JSON schema, or a forced tool call).
  structuredCalls: number;
  // Of those, the ones whose JSON did not parse, or that returned no tool call when one was forced.
  parseFailures: number;
  // Where the turn's time went, one entry per run of a stage, in the order they finished.
  stages: StageTiming[];
  // The providers the calls ran on, as the gateway named them. A call that named none adds nothing.
  providers?: Provider[];
};

// startedAt is seconds after the turn began, so two stages that overlap can be told from two that
// ran in turn.
export type StageTiming = { stage: string; seconds: number; startedAt: number };

// A turn inside a turn (runTurn measures its graph, and so does the script around it) reports its
// calls to every meter around it. Without the parent, the outer turn counted nothing: the real run
// of npm run ops:measure read 0 model calls and $0.
// budgeted marks the meter of a budgeted run (src/server/ops/spend.ts), which writes its own ledger
// line, so a call under it is not counted again as outside spend.
type Meter = Omit<TurnMetrics, "seconds" | "providers"> & { providers: Provider[]; pending: Promise<void>[]; parent?: Meter; began: number; budgeted?: boolean };

const current = new AsyncLocalStorage<Meter>();

// One model call, as the gateway saw it (src/server/gateway.ts reports each one here).
//   cost       dollars, or null when the answer carried none and no price was known
//   structured the call asked for a typed answer (structured output, or a tool call it must make)
//   parsed     that answer matched its schema; always true for a call that asked for none
//   provider   the provider the call ran on; an older gateway (a tag before lesson 23) names none
export type Call = {
  cost: number | null;
  structured: boolean;
  parsed: boolean;
  provider?: Provider;
};

function note(providers: Provider[], provider: Provider | undefined) {
  if (provider && !providers.includes(provider)) providers.push(provider);
}

function add(meter: Meter | undefined, call: Call) {
  if (!meter) return;
  add(meter.parent, call);
  meter.calls += 1;
  note(meter.providers, call.provider);
  if (call.cost === null) meter.callsWithoutCost += 1;
  else meter.costUsd += call.cost;
  if (call.structured) {
    meter.structuredCalls += 1;
    if (!call.parsed) meter.parseFailures += 1;
  }
}

// Counts one call on the turn that is running and every turn around it. Outside a turn it does
// nothing. A call whose cost is still being worked out (a price read from Langfuse) passes a
// promise, and the turn waits for it before it reports.
export function recordCall(call: Call | Promise<Call>) {
  const meter = current.getStore();
  if (!underBudgetedRun(meter)) tallyOutside(call);
  if (!meter) return;
  const promise = Promise.resolve(call).then((done) => add(meter, done), () => add(meter, { cost: null, structured: false, parsed: true }));
  for (let at: Meter | undefined = meter; at; at = at.parent) at.pending.push(promise);
}

// Calls no budgeted run counts: app turns, live tests, a child process a script starts (issue #126).
// Each process writes them to the ledger as one line when it ends (flushOutsideSpend in spend.ts). A
// call whose cost has not arrived when it is read counts as a call without cost.
type Outside = { calls: number; costUsd: number; callsWithoutCost: number; unsettled: number; providers: Provider[] };
const freshOutside = (): Outside => ({ calls: 0, costUsd: 0, callsWithoutCost: 0, unsettled: 0, providers: [] });
let outside: Outside = freshOutside();

function underBudgetedRun(meter: Meter | undefined): boolean {
  for (let at = meter; at; at = at.parent) if (at.budgeted) return true;
  return false;
}

function tallyOutside(call: Call | Promise<Call>) {
  const tally = outside;
  tally.unsettled += 1;
  void Promise.resolve(call).then(
    (done) => settle(tally, done.cost, done.provider),
    () => settle(tally, null, undefined)
  );
}

function settle(tally: Outside, cost: number | null, provider: Provider | undefined) {
  tally.unsettled -= 1;
  tally.calls += 1;
  note(tally.providers, provider);
  if (cost === null) tally.callsWithoutCost += 1;
  else tally.costUsd += cost;
}

// What was spent outside every budgeted run since the last take, and a fresh tally from here on.
export function takeOutsideSpend(): { calls: number; costUsd: number; callsWithoutCost: number; providers: Provider[] } {
  const taken = outside;
  outside = freshOutside();
  return { calls: taken.calls + taken.unsettled, costUsd: taken.costUsd, callsWithoutCost: taken.callsWithoutCost + taken.unsettled, providers: taken.providers };
}

// Marks a meter as a budgeted run's own (src/server/ops/spend.ts budgetedRun).
export function markBudgeted(meter: MeterHandle): void {
  meter.budgeted = true;
}

// Runs one turn and returns what it cost. The metrics are reported even when the turn throws.
export async function measureTurn<T>(run: () => Promise<T>, report: (metrics: TurnMetrics) => void | Promise<void>): Promise<T> {
  const started = performance.now();
  const meter: Meter = { calls: 0, costUsd: 0, callsWithoutCost: 0, structuredCalls: 0, parseFailures: 0, stages: [], providers: [], pending: [], parent: current.getStore(), began: started };
  try {
    return await current.run(meter, run);
  } finally {
    await Promise.allSettled(meter.pending);
    const { pending: _pending, parent: _parent, began: _began, ...counts } = meter;
    await Promise.resolve(report({ seconds: (performance.now() - started) / 1000, ...counts })).catch((error: Error) =>
      console.warn(`The turn metrics were not recorded: ${error.message}`)
    );
  }
}

// The most one turn may spend. The supervisor asks before each agent runs, and a turn past
// either cap stops and withholds its reply (docs/adr/0001-desk-agents.md).
export type TurnBudget = { calls: number; costUsd: number };

// The most one turn may spend. The dollar cap is the spend cap per question in docs/measures.md
// (ops.cost_per_question_usd), which a test holds equal. It fits the supervisor's MAX_TRIES rounds
// on Claude, with room for one more Research step (CLAUDE_ROUND_USD below, and a test). The call
// cap is twice the one-loop desk's 9.7 calls per question (the S2 baseline), so on a cheaper
// provider a turn that loops is stopped by its calls.
export const TURN_BUDGET: TurnBudget = { calls: 20, costUsd: 0.05 };

// One round of a turn on Claude, measured on 30 Nov 2026: Research and its search grading on Haiku
// 5.5, the Writer on Sonnet 5.5 (0.0154 USD of it), the Verifier on Haiku 5.5. Claude is the dearest
// provider, so a cap that fits its rounds fits every provider's.
export const CLAUDE_ROUND_USD = 0.0207;

// Whether the turn that is running is still inside its budget. It waits for the calls already
// made to be counted, so a reading is never short. Outside a turn there is nothing to count.
export async function withinBudget(budget: TurnBudget, meter: MeterHandle | undefined = current.getStore()): Promise<boolean> {
  if (!meter) return true;
  await Promise.allSettled(meter.pending);
  return meter.calls < budget.calls && meter.costUsd < budget.costUsd;
}

// The meter of the turn that is running, to be read later from any depth. A check made inside a
// nested turn reads the nested meter; a run that holds its own handle reads its whole spend.
export type MeterHandle = Meter;
export function currentMeter(): MeterHandle | undefined {
  return current.getStore();
}

// Times one stage of the turn that is running (the router, the search, the answer, a check) and
// records it on that turn and every turn around it. Outside a turn it only runs the work. A stage
// that throws is still timed.
export async function timed<T>(stage: string, work: () => Promise<T>): Promise<T> {
  const meter = current.getStore();
  const start = performance.now();
  try {
    return await work();
  } finally {
    if (meter) {
      for (let at: Meter | undefined = meter; at; at = at.parent) {
        at.stages.push({ stage, seconds: round3((performance.now() - start) / 1000), startedAt: round3((start - at.began) / 1000) });
      }
    }
  }
}

const round3 = (value: number) => Math.round(value * 1000) / 1000;
