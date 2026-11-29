// Lesson 23, on the real models (npm run check:live): the spend ledger adds up to what Langfuse
// priced (issue #126). A child process makes one call inside a budgeted run and one outside every
// run, then ends. Its ledger lines must sum, within 5%, to the cost Langfuse records for that
// process's generations and embeddings. On 27 Nov 2026 the ledger held $1.21 while the key showed
// $5.92, because calls outside a budgeted run were never written.
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const SELF = fileURLToPath(import.meta.url);

if (process.env.SPEND_LIVE_CHILD) {
  const { stopTracing } = await import("../../../scripts/live-spans");
  const { evalRunner } = await import("../../../scripts/agent-prompts");
  const { embed, structured } = await import("../gateway");
  const { budgetedRun } = await import("./spend");
  await evalRunner();
  await budgetedRun({ script: "spend-live", budget: { calls: 5, costUsd: 0.01 } }, () => embed(["What is the usual adult dose of CardioNex?"]));
  // Outside every budgeted run, as an app turn or a live test calls a model.
  await structured({
    stage: "intake",
    name: "spend-live-outside",
    system: "You read a message to a medical information desk and say whether it asks for a dose.",
    messages: [{ role: "user", content: "What is the usual adult dose of CardioNex?" }],
    schemaName: "topic",
    schema: z.object({ asks_for_a_dose: z.boolean() })
  });
  await stopTracing();
} else {
  test("the spend ledger matches Langfuse's cost for the same process, within 5%", async () => {
    await import("../load-env");
    const { env } = await import("../env");
    const dir = mkdtempSync(path.join(tmpdir(), "spend-live-"));
    const ledger = path.join(dir, "spend.jsonl");
    try {
      const from = new Date(Date.now() - 2000);
      execFileSync(process.execPath, ["--import", "tsx", SELF], { env: { ...process.env, SPEND_LIVE_CHILD: "1", SPEND_LEDGER_PATH: ledger }, stdio: "inherit" });
      const to = new Date(Date.now() + 2000);
      const lines = readFileSync(ledger, "utf8").trim().split("\n").map((text) => JSON.parse(text) as { script: string; cost_usd: number; calls: number; calls_without_cost: number });
      assert.deepEqual(lines.map((line) => line.script), ["spend-live", "spend.live.ts (outside a budgeted run)"]);
      assert.ok(lines.every((line) => line.calls === 1 && line.calls_without_cost === 0), JSON.stringify(lines));
      const ledgerUsd = lines.reduce((sum, line) => sum + line.cost_usd, 0);

      const query = {
        view: "observations",
        metrics: [{ measure: "totalCost", aggregation: "sum" }, { measure: "count", aggregation: "count" }],
        dimensions: [{ field: "type" }],
        filters: [{ column: "metadata", operator: "contains", key: "resourceAttributes.process.command", value: SELF, type: "stringObject" }],
        fromTimestamp: from.toISOString(),
        toTimestamp: to.toISOString()
      };
      const url = new URL("/api/public/v2/metrics", env.langfuseBaseUrl);
      url.searchParams.set("query", JSON.stringify(query));
      const auth = Buffer.from(`${env.langfusePublicKey}:${env.langfuseSecretKey}`).toString("base64");
      // Langfuse takes a few seconds to ingest and price the two calls.
      let langfuseUsd = 0;
      let priced = 0;
      for (let attempt = 0; attempt < 24 && priced < 2; attempt += 1) {
        if (attempt) await new Promise((resolve) => setTimeout(resolve, 5000));
        const response = await fetch(url, { headers: { authorization: `Basic ${auth}` } });
        assert.ok(response.ok, `Langfuse answered ${response.status} to the metrics query`);
        const rows = ((await response.json()) as { data: Array<{ type: string; sum_totalCost?: number | null; count_count?: number | string }> }).data.filter(
          (row) => row.type === "GENERATION" || row.type === "EMBEDDING"
        );
        priced = rows.reduce((sum, row) => sum + Number(row.count_count ?? 0), 0);
        langfuseUsd = rows.reduce((sum, row) => sum + Number(row.sum_totalCost ?? 0), 0);
      }
      assert.equal(priced, 2, "Langfuse holds both calls of the child process");
      assert.ok(langfuseUsd > 0, "Langfuse priced the calls");
      assert.ok(Math.abs(ledgerUsd - langfuseUsd) <= 0.05 * langfuseUsd, `ledger $${ledgerUsd}, Langfuse $${langfuseUsd}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
