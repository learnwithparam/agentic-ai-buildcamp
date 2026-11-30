import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CLAUDE_ROUND_USD, measureTurn, recordCall, takeOutsideSpend as takeOutsideSpendForTest, withinBudget, TURN_BUDGET } from "./meter";
import { MAX_TRIES } from "../supervisor";
import { scoreTurn } from "./metrics";
import { budgetedRun, flushOutsideSpend, OverBudget } from "./spend";
import { existsSync, mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PINNED_DAY, resolveToday } from "./today";
import { TODAY } from "../labels";

// Lesson 23. No model call, no database: the date rule, the meter's reading of a model answer,
// and the scores a turn sends.

test("without an override, today is the real day in UTC", () => {
  assert.equal(resolveToday({}, new Date("2027-03-04T23:59:59Z")), "2027-03-04");
  assert.equal(resolveToday({ MEDINFO_TODAY: "" }, new Date("2027-03-04T01:00:00Z")), "2027-03-04");
});

test("MEDINFO_TODAY pins the day, and only a real day is taken", () => {
  assert.equal(resolveToday({ MEDINFO_TODAY: PINNED_DAY }, new Date("2030-01-01T00:00:00Z")), PINNED_DAY);
  for (const bad of ["tomorrow", "2026-13-01", "2026-02-30", "26-11-23"]) {
    assert.throws(() => resolveToday({ MEDINFO_TODAY: bad }), /MEDINFO_TODAY/);
  }
});

test("the labels' TODAY follows the environment this test runs in", () => {
  assert.equal(TODAY, resolveToday());
  if (process.env.MEDINFO_TODAY) assert.equal(TODAY, process.env.MEDINFO_TODAY);
});

test("the scripts that read stored answers or the dataset run on the pinned day", () => {
  const scripts = (JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> }).scripts;
  for (const name of ["dataset:run", "release:gate", "judge:calibrate", "citations:audit", "check", "check:live", "ops:measure"]) {
    assert.match(scripts[name]!, new RegExp(`MEDINFO_TODAY=\\$\\{MEDINFO_TODAY:-${PINNED_DAY}\\}`), name);
  }
  assert.match(readFileSync(".githooks/pre-push", "utf8"), new RegExp(`MEDINFO_TODAY="\\$\\{MEDINFO_TODAY:-${PINNED_DAY}\\}"`));
});

test("a turn's model calls are summed, a failed call counts with no cost, and nothing is counted outside a turn", async () => {
  // The gateway records each call's cost and whether its answer parsed (src/server/gateway.ts traced).
  recordCall({ cost: 0.01, structured: true, parsed: true });
  let seen: Parameters<Parameters<typeof measureTurn>[1]>[0] | undefined;
  const value = await measureTurn(
    async () => {
      recordCall({ cost: 0.02, structured: true, parsed: false });
      recordCall(Promise.resolve({ cost: 0.03, structured: true, parsed: true }));
      recordCall(Promise.reject(new Error("the gateway refused")));
      return "done";
    },
    (metrics) => void (seen = metrics)
  );
  assert.equal(value, "done");
  assert.equal(seen?.calls, 3);
  assert.equal(seen?.structuredCalls, 2);
  assert.equal(seen?.parseFailures, 1);
  assert.equal(seen?.callsWithoutCost, 1);
  assert.ok(Math.abs((seen?.costUsd ?? 0) - 0.05) < 1e-9);
});

test("a turn stays within its budget of calls and dollars, read from the meter", async () => {
  const send = async () => recordCall({ cost: 0.01, structured: false, parsed: true });
  const budget = { calls: 3, costUsd: 0.025 };
  assert.equal(await withinBudget(budget), true, "outside a turn there is nothing to count");
  const readings = await measureTurn(async () => {
    const seen: boolean[] = [await withinBudget(budget)];
    for (let i = 0; i < 3; i += 1) {
      await send();
      seen.push(await withinBudget(budget));
    }
    return seen;
  }, () => {});
  // $0.01 and $0.02 are inside; the third call reaches 3 calls and $0.03, past both caps.
  assert.deepEqual(readings, [true, true, true, false]);
});

test("a budgeted script stops at its cap and writes what it spent to the ledger", async () => {
  const send = async () => recordCall({ cost: 0.01, structured: false, parsed: true, provider: "anthropic" });
  const dir = mkdtempSync(path.join(tmpdir(), "spend-"));
  const ledger = path.join(dir, "spend.jsonl");
  try {
    let cases = 0;
    const run = budgetedRun({ script: "test-run", budget: { calls: 100, costUsd: 0.035 }, ledger }, async (checkBudget) => {
      for (let i = 0; i < 10; i += 1) {
        await checkBudget();
        // A case is a turn of its own; its calls still reach the script's meter.
        await measureTurn(() => send(), () => {});
        cases += 1;
      }
    });
    await assert.rejects(run, OverBudget);
    assert.equal(cases, 4, "$0.01 a case: the fifth case would start past $0.035");
    const lines = readFileSync(ledger, "utf8").trim().split("\n").map((text) => JSON.parse(text));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].script, "test-run");
    assert.equal(lines[0].calls, 4);
    assert.ok(Math.abs(lines[0].cost_usd - 0.04) < 1e-9);
    assert.equal(lines[0].stopped_on_budget, true);
    // The provider the calls ran on, as the gateway reported each one, not what MODEL_PROVIDER
    // says: a measure meant for Claude that ran elsewhere shows.
    assert.equal(lines[0].provider, "anthropic");
    // A check made inside a case's own turn still reads the whole run: 2 cases of 2 calls each
    // reach the 3-call cap, though each case alone made only 2.
    let nested = 0;
    const deep = budgetedRun({ script: "nested-run", budget: { calls: 3, costUsd: 1 }, ledger }, async (checkBudget) => {
      for (let i = 0; i < 5; i += 1) {
        await measureTurn(async () => {
          await checkBudget();
          await send();
          await send();
        }, () => {});
        nested += 1;
      }
    });
    await assert.rejects(deep, OverBudget);
    assert.equal(nested, 2);
    unlinkSync(ledger);
    await budgetedRun({ script: "fake-run", budget: { calls: 1, costUsd: 0.01 }, ledger }, async () => {});
    assert.equal(existsSync(ledger), false, "a run with no model call writes no line");
  } finally {
    if (existsSync(ledger)) unlinkSync(ledger);
    rmdirSync(dir);
  }
});

test("a call made outside every budgeted run still reaches the ledger, once (issue #126)", async () => {
  // App turns and the live tests call models with no budgeted run around them. On 28 Nov 2026 the
  // ledger missed $0.0058 of one gate's window that way: the check:live child calls models too.
  const dir = mkdtempSync(path.join(tmpdir(), "outside-"));
  const ledger = path.join(dir, "spend.jsonl");
  const send = (cost: number) => recordCall({ cost, structured: false, parsed: true });
  try {
    flushOutsideSpend(ledger);
    if (existsSync(ledger)) unlinkSync(ledger);
    send(0.01);
    await measureTurn(async () => send(0.02), () => {});
    recordCall(Promise.reject(new Error("the gateway refused")));
    await budgetedRun({ script: "inside", budget: { calls: 10, costUsd: 1 }, ledger }, async () => send(0.04));
    await new Promise((resolve) => setImmediate(resolve));
    flushOutsideSpend(ledger, "app");
    flushOutsideSpend(ledger, "app");
    const lines = readFileSync(ledger, "utf8").trim().split("\n").map((text) => JSON.parse(text));
    assert.deepEqual(lines.map((line) => line.script), ["inside", "app (outside a budgeted run)"]);
    assert.equal(lines[1].calls, 3);
    assert.equal(lines[1].calls_without_cost, 1);
    assert.ok(Math.abs(lines[1].cost_usd - 0.03) < 1e-9, "the budgeted run's $0.04 is not counted twice");
    assert.equal(lines[1].budget_usd, 0);
  } finally {
    if (existsSync(ledger)) unlinkSync(ledger);
    rmdirSync(dir);
  }
});

test("a turn's numbers become scores on its trace, and a turn with an unpriced call gets no cost", () => {
  const sent: Array<{ traceId: string; name: string; value: number; dataType: string }> = [];
  const langfuse = { score: { create: (score: (typeof sent)[number]) => void sent.push(score), flush: async () => {} } };
  const metrics = { seconds: 12.3456, calls: 3, costUsd: 0.0123456789, callsWithoutCost: 0, structuredCalls: 2, parseFailures: 1, stages: [] };
  scoreTurn(langfuse, "trace-1", metrics);
  assert.deepEqual(
    sent.map(({ name, value }) => [name, value]),
    [
      ["latency_seconds", 12.35],
      ["cost_usd", 0.012346],
      ["parse_failures", 1]
    ]
  );
  assert.ok(sent.every((score) => score.traceId === "trace-1" && score.dataType === "NUMERIC"));
  sent.length = 0;
  scoreTurn(langfuse, "trace-2", { ...metrics, callsWithoutCost: 1 });
  assert.deepEqual(sent.map((score) => score.name), ["latency_seconds", "parse_failures"]);
  sent.length = 0;
  scoreTurn(langfuse, undefined, metrics);
  assert.deepEqual(sent, []);
});

// Issue #153. On Claude one round (Research, the Writer on Sonnet, the Verifier) cost 0.0207 USD, so a
// 0.02 USD cap stopped every answer the Verifier sent back once, and the doctor got "more lookups than
// one answer may use". The cap must let the supervisor's own loop finish: MAX_TRIES rounds.
test("the turn's dollar cap lets every round the supervisor plans finish on Claude", () => {
  assert.ok(TURN_BUDGET.costUsd >= MAX_TRIES * CLAUDE_ROUND_USD, `cap ${TURN_BUDGET.costUsd} < ${MAX_TRIES} rounds of ${CLAUDE_ROUND_USD}`);
});

test("the turn's dollar cap is the spend cap per question in docs/measures.md", () => {
  const row = readFileSync("docs/measures.md", "utf8")
    .split("\n")
    .find((line) => line.includes("ops.cost_per_question_usd"));
  const cap = Number(row?.match(/\|\s*<=\s*([\d.]+)\s*\|/)?.[1]);
  assert.equal(TURN_BUDGET.costUsd, cap);
});

// A tag before lesson 23 keeps an older gateway that calls only OpenRouter and names no provider,
// and an older env.ts with no MODEL_PROVIDER, so the ledger reads the provider from the calls.
test("a ledger line names the providers its calls ran on, or unknown when none said", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "spend-"));
  const ledger = path.join(dir, "spend.jsonl");
  try {
    await budgetedRun({ script: "mixed", budget: { calls: 10, costUsd: 1 }, ledger }, async () => {
      recordCall({ cost: 0.01, structured: false, parsed: true, provider: "openrouter" });
      recordCall({ cost: 0.01, structured: true, parsed: true, provider: "anthropic" });
    });
    await budgetedRun({ script: "unnamed", budget: { calls: 10, costUsd: 1 }, ledger }, async () => {
      recordCall({ cost: 0.01, structured: false, parsed: true });
    });
    takeOutsideSpendForTest();
    recordCall({ cost: 0.02, structured: false, parsed: true, provider: "anthropic" });
    await new Promise((resolve) => setImmediate(resolve));
    flushOutsideSpend(ledger, "outside");
    const lines = readFileSync(ledger, "utf8").trim().split("\n").map((text) => JSON.parse(text) as { script: string; provider: string });
    assert.deepEqual(lines.map((line) => [line.script, line.provider]), [
      ["mixed", "anthropic+openrouter"],
      ["unnamed", "unknown"],
      ["outside (outside a budgeted run)", "anthropic"]
    ]);
  } finally {
    if (existsSync(ledger)) unlinkSync(ledger);
    rmdirSync(dir);
  }
});
