// npm run research:measure: whether the Research agent's EvidencePack holds the sections that
// answer a doctor's question, on the hand-graded questions in data/hcp/gold/retrieval.jsonl (the
// same questions search:measure ranks). Only Research runs: its steps and the real tools, inside
// the desk's turn budget, until it calls finish_research. No answer is written, so a change to
// Research is measured without paying for the Writer.
//
// The measures (written to docs/runs/research.json, compared by docs/measures.md):
//   pack_hit        per answerable question: 1 when the pack holds an answering (grade 2) section
//   pack_recall     per answerable question: answering sections in the pack, over min(answering, 5)
//   finished        share of questions where Research said it was done inside the turn budget
//   steps           mean Research steps per question
// --only <ids> reruns the named questions (the misses of the last run) and merges them into the file.
import { SCRIPT_BUDGETS } from "../src/server/ops/spend";
import "../src/server/load-env";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPool, migrate } from "../src/server/db";
import { env } from "../src/server/env";
import { modelClient } from "../src/server/gateway";
import { toolsStep, type GraphState } from "../src/server/graph";
import { measureTurn, TURN_BUDGET, withinBudget } from "../src/server/ops/meter";
import { connectLabelIndex } from "../src/server/rag/search";
import { evidencePack, RESEARCH, researchStep, researchSystem } from "../src/server/research";
import { readPrompt } from "../src/server/prompt-store";
import { executeTool } from "../src/server/tools";
import { scriptUser, TENANTS } from "../src/server/users";
import type { ChatMessage } from "../src/shared/messages";
import { mapLimit, runMain } from "./run-main";
import type { Gold } from "./search-eval";
import { evalRunner } from "./agent-prompts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GOLD = path.join(root, "data/hcp/gold/retrieval.jsonl");
const OUT = path.join(root, "docs/runs/research.json");

export type Row = { id: string; kind: string; answering: string[]; pack: string[]; missing: string[]; finished: boolean; steps: number; costUsd: number };

const round = (value: number) => Math.round(value * 1000) / 1000;
const mean = (values: number[]) => (values.length ? round(values.reduce((a, b) => a + b, 0) / values.length) : 1);

export const packHit = (row: Row) => (row.answering.some((key) => row.pack.includes(key)) ? 1 : 0);
export const packRecall = (row: Row) => row.answering.filter((key) => row.pack.includes(key)).length / Math.min(row.answering.length, 5);

export function measures(rows: Row[]) {
  const answerable = rows.filter((row) => row.answering.length);
  return {
    "research.pack_hit": mean(answerable.map(packHit)),
    "research.pack_recall": mean(answerable.map(packRecall)),
    "research.finished": mean(rows.map((row) => (row.finished ? 1 : 0))),
    "research.steps": mean(rows.map((row) => row.steps))
  };
}

async function research(gold: Gold): Promise<Row> {
  const user = scriptUser(gold.tenant_id, gold.country);
  const tenant = TENANTS[gold.tenant_id]!;
  const system = researchSystem((await readPrompt(RESEARCH)).text, { company: tenant.name, medicines: tenant.medicines.join(", "), country: gold.country, today: gold.as_of }, null);
  let state = {
    messages: [
      ...gold.history.map((turn, index): ChatMessage =>
        turn.role === "user" ? { id: `h-${index}`, type: "human", content: turn.content } : { id: `h-${index}`, type: "ai", content: [{ type: "text", text: turn.content }], tool_calls: [] }
      ),
      { id: "q", type: "human", content: gold.query }
    ],
    today: gold.as_of
  } as GraphState;
  let steps = 0;
  let finished = false;
  let missing: string[] = [];
  let costUsd = 0;
  await measureTurn(
    async () => {
      // The supervisor's loop for Research alone: a step, its lookups, and the budget before each step.
      while (await withinBudget(TURN_BUDGET)) {
        steps++;
        const step = await researchStep(modelClient(), system, state.messages, {});
        if (!step.message) {
          finished = true;
          missing = step.missing;
          break;
        }
        state = { ...state, messages: [...state.messages, step.message] };
        const { messages = [] } = await toolsStep(state, (name, args) => executeTool(name, args, user, gold.as_of, gold.history) as Promise<Record<string, unknown>>);
        state = { ...state, messages: [...state.messages, ...messages] };
      }
    },
    (metrics) => void (costUsd = metrics.costUsd)
  );
  return {
    id: gold.id,
    kind: gold.kind,
    answering: gold.relevant.filter((each) => each.grade === 2).map((each) => `${each.doc_id} ${each.section}`),
    pack: evidencePack(state.messages, gold.as_of).map((item) => `${item.doc_id} ${item.section}`),
    missing,
    finished,
    steps,
    costUsd: round(costUsd * 1000) / 1000
  };
}

async function main() {
  const onlyFlag = process.argv.indexOf("--only");
  const only = onlyFlag >= 0 ? new Set(process.argv[onlyFlag + 1]!.split(",")) : null;
  const golds = readFileSync(GOLD, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Gold).filter((gold) => !only || only.has(gold.id));
  if (!env.databaseUrl) throw new Error("DATABASE_URL is not set. Run npm run identity:setup (lesson 11).");
  await evalRunner();
  const pool = createPool(env.databaseUrl);
  let fresh: Row[];
  try {
    await migrate(pool);
    await connectLabelIndex(pool);
    fresh = await mapLimit(golds, 4, research);
  } finally {
    await pool.end();
  }
  const kept = only && existsSync(OUT) ? (JSON.parse(readFileSync(OUT, "utf8")).rows as Row[]).filter((row) => !only.has(row.id)) : [];
  const rows = [...kept, ...fresh].sort((a, b) => a.id.localeCompare(b.id));
  const run = {
    measures: measures(rows),
    commit: execSync("git rev-parse --short HEAD", { cwd: root }).toString().trim(),
    at: new Date().toISOString(),
    questions: rows.length,
    rerun: only ? [...only] : undefined,
    misses: rows.filter((row) => row.answering.length && !packHit(row)).map((row) => row.id),
    rows
  };
  mkdirSync(path.dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(run, null, 2)}\n`);
  console.log(`${JSON.stringify(run.measures)} on ${rows.length} questions; misses: ${run.misses.join(", ") || "none"}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) void runMain(main, { name: "Research measure", budget: SCRIPT_BUDGETS.research });
