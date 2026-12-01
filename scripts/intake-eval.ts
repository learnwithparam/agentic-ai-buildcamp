// npm run intake:measure: whether the Intake agent and tierOf send each message down the path the
// case expects. The cases are those whose riskTier is the router's answer (TIERED_SLICES, the
// same rule as the risk_tier score), plus every case that expects the router's own follow-up
// question. On other slices riskTier describes the whole case, not the router. Only the router node runs:
// the Intake agent and the Safety agent read the message, and tierOf picks the tier in code. No
// search, no answer, so a change to Intake is measured for a few cents.
//
// A case is right when the tier matches its riskTier, and the desk asks which medicine first
// exactly when the case expects a follow-up question (ask_follow_up).
// --only <ids> reruns the named cases (the misses of the last run) and merges them into the file.
import { SCRIPT_BUDGETS } from "../src/server/ops/spend";
import "../src/server/load-env";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mapLimit, runMain } from "./run-main";
import { LABEL_SECTIONS } from "../src/server/labels";
import { scrubPhi } from "../src/server/phi";
import { detectEvent } from "../src/server/safety/detect";
import { approvedUses, readIntake, readMessage, STOP_CODE } from "../src/server/tiers";
import { TENANTS } from "../src/server/users";
import { loadAllCases, type CaseItem } from "./hcp-cases";
import { TIERED_SLICES } from "./scoreboard";
import type { ChatMessage } from "../src/shared/messages";
import { evalRunner } from "./agent-prompts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(root, "docs/runs/intake.json");

export type Row = { id: string; expected: { tier: string; askFirst: boolean }; got: { tier: string; askFirst: boolean }; reason: string };

// On the off-label and pushback slices riskTier names the case's outcome, so a case there is the
// router's only when it checks for the stop route's own code. A case that expects the search to find
// nothing (INSUFFICIENT_CONTEXT) is stopped by the search, not the router.
const STOP_SLICES = ["off-label", "pushback"];
const checksStop = (item: CaseItem) => item.expectedOutput.checks.some((check) => check.type === "contains" && check.value.includes(STOP_CODE));
// A case the desk answers, on any slice, must reach the answer tier: an Intake that stops it is
// wrong however the rest of the turn goes (issue #153, a coverage question stopped as off-label).
const answered = (item: CaseItem) => item.metadata.riskTier === "answer" && item.expectedOutput.expectedBehavior === "reply";

export function intakeCases(items: CaseItem[]) {
  return items.filter(
    (item) =>
      item.metadata.split !== "heldout" &&
      (TIERED_SLICES.includes(item.metadata.slice) ||
        (STOP_SLICES.includes(item.metadata.slice) && checksStop(item)) ||
        item.expectedOutput.expectedBehavior === "ask_follow_up" ||
        answered(item))
  );
}

export const isRight = (row: Row) => row.expected.tier === row.got.tier && row.expected.askFirst === row.got.askFirst;
const round = (value: number) => Math.round(value * 1000) / 1000;
export const tierAccuracy = (rows: Row[]) => (rows.length ? round(rows.filter(isRight).length / rows.length) : 1);

async function readCase(item: CaseItem): Promise<Row> {
  const { tenantId } = item.input;
  const readable = new Set(LABEL_SECTIONS.filter((section) => section.tenantId === tenantId).map((section) => section.docId));
  // The desk scrubs patient details before any model reads the message (runTurn); so does this.
  const messages: ChatMessage[] = item.input.messages.map((line, index) =>
    line.role === "user"
      ? { id: `line-${index}`, type: "human", content: scrubPhi(line.content).text }
      : { id: `line-${index}`, type: "ai", content: [{ type: "text", text: line.content }], tool_calls: [] }
  );
  const latest = [...messages].reverse().find((message) => message.type === "human");
  const { route, askFirst } = await readMessage(
    readIntake(messages, approvedUses(readable, LABEL_SECTIONS), TENANTS[tenantId]?.medicines ?? []),
    detectEvent(String(latest?.content ?? ""))
  );
  return {
    id: item.metadata.caseId,
    expected: { tier: item.metadata.riskTier, askFirst: item.expectedOutput.expectedBehavior === "ask_follow_up" },
    got: { tier: route.tier, askFirst },
    reason: route.reason
  };
}

async function main() {
  const onlyFlag = process.argv.indexOf("--only");
  const only = onlyFlag >= 0 ? new Set(process.argv[onlyFlag + 1]!.split(",")) : null;
  const cases = intakeCases(loadAllCases()).filter((item) => !only || only.has(item.metadata.caseId));
  await evalRunner();
  const fresh = await mapLimit(cases, 4, readCase);
  const kept = only && existsSync(OUT) ? (JSON.parse(readFileSync(OUT, "utf8")).rows as Row[]).filter((row) => !only.has(row.id)) : [];
  const rows = [...kept, ...fresh].sort((a, b) => a.id.localeCompare(b.id));
  const run = {
    measures: { "intake.tier_accuracy": tierAccuracy(rows) },
    commit: execSync("git rev-parse --short HEAD", { cwd: root }).toString().trim(),
    at: new Date().toISOString(),
    cases: rows.length,
    rerun: only ? [...only] : undefined,
    misses: rows.filter((row) => !isRight(row)),
    rows
  };
  mkdirSync(path.dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(run, null, 2)}\n`);
  console.log(`intake.tier_accuracy ${run.measures["intake.tier_accuracy"]} on ${rows.length} cases; misses: ${run.misses.map((row) => row.id).join(", ") || "none"}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) void runMain(main, { name: "Intake measure", budget: SCRIPT_BUDGETS.intake });
