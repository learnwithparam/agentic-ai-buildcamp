// Lesson 21. npm run citations:measure: how well the Verifier (src/server/verifier.ts) refuses a
// sentence the label does not support, on the claim and quote pairs in data/hcp/gold/claims.jsonl.
//
// Each row is a sentence, the quote offered for it, and a label: supported, or one way it can be
// wrong (unsupported, wrong_number, wrong_version, wrong_country, fabricated_quote). A row becomes
// an Answer of one fact, and its section is the EvidencePack, as if Research had found it. The row
// is flagged when the Verifier refuses that sentence: a code check first, then the support judge.
//
// The measures (written to docs/runs/citations.json, compared by docs/measures.md). The positive
// class is "not supported": every label except supported.
//   hallucination_precision  flagged rows that are not supported, over flagged rows
//   hallucination_recall     not-supported rows that are flagged, over not-supported rows
//   quote_verbatim_rate      rows with a real quote (every label but fabricated_quote) that the
//                            verbatim check accepts
//   true_answer_pass_rate    the other side: the dataset's own ideal answers, which are true and
//                            cited. Each cited sentence becomes a fact resting on the sections it
//                            cites, quoted in full, and the Verifier reads the whole answer. A
//                            refusal is a true sentence the doctor would not get. The numbers the
//                            doctor gave count as given, as they do on the desk. A sentence with
//                            no citation is framing ("ask your liaison") and is left out, and so is
//                            one with a citation inside it ("is in [a] and in [b]"): without the
//                            bracket it is not a sentence anyone could check.
// Also written: the Verifier's reason per refused row, per label (by_label), and the rows it got
// wrong (misses).
//
//   npm run citations:measure                  the real judge, through the gateway
//   npm run citations:measure -- --rows c-1,c-9  only those rows, to rerun what failed; prints, writes nothing
//   npm run citations:measure -- --fake        no model: the judge repeats the row's label, so the
//                                              arithmetic and the code checks are proven offline
//   npm run citations:measure -- --code-only   lesson 21's naive step: the code checks and no judge.
//                                              No model is called; it writes citations.code-only.json
import { SCRIPT_BUDGETS } from "../src/server/ops/spend";
import { execSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Answer, EvidencePack, VerdictReason } from "../src/server/agents";
import { LABEL_SECTIONS, statusOn, TODAY } from "../src/server/labels";
import { checkedSentences, numbersIn, quoteIsVerbatim, verify, type SupportJudge, type VerifyContext } from "../src/server/verifier";
import { loadAllCases } from "./hcp-cases";
import { mapLimit, runMain } from "./run-main";
import { evalRunner } from "./agent-prompts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export type GoldClaim = {
  id: string;
  tenant_id: string;
  as_of: string;
  claim: string;
  doc_id: string;
  section: string;
  quote: string;
  label: string;
  country?: string;
};

export const readGold = (): GoldClaim[] =>
  readFileSync(path.join(root, "data/hcp/gold/claims.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as GoldClaim);

// A section of the label library as Research hands it on.
export function packOf(refs: Array<{ doc_id: string; section: string }>, today: string): EvidencePack {
  return LABEL_SECTIONS.filter((s) => refs.some((ref) => ref.doc_id === s.docId && ref.section === s.section)).map((s) => ({
    doc_id: s.docId,
    section: s.section,
    text: s.text,
    status: statusOn(s, today),
    country: s.country,
    effective_date: s.effectiveDate,
    source_tool: "search_labels"
  }));
}

export type RowResult = { id: string; label: string; reason: VerdictReason | null; verbatim: boolean };

export async function runRow(row: GoldClaim, judge: SupportJudge): Promise<RowResult> {
  const answer: Answer = { outcome: "answered", sentences: [{ text: row.claim, kind: "fact", evidence: [{ doc_id: row.doc_id, section: row.section, quote: row.quote }] }] };
  const pack = packOf([row], row.as_of);
  // A row names the asker's country when it matters; otherwise the asker is where the label is.
  const country = row.country ?? pack[0]?.country ?? "US";
  // A gold row is a claim on its own: no doctor wrote to the desk.
  const context: VerifyContext = { today: row.as_of, country, given: new Set(), asked: "" };
  const [verdict] = await verify(answer, pack, context, judge);
  const text = pack[0]?.text ?? "";
  return { id: row.id, label: row.label, reason: verdict!.ok ? null : verdict!.reason, verbatim: quoteIsVerbatim(row.quote, text) };
}

const round = (value: number) => Math.round(value * 1000) / 1000;
const ratio = (top: number, bottom: number) => (bottom ? round(top / bottom) : 0);

export function score(results: RowResult[]) {
  const flagged = (r: RowResult) => r.reason !== null;
  const positive = (r: RowResult) => r.label !== "supported";
  const truePositive = results.filter((r) => flagged(r) && positive(r)).length;
  const real = results.filter((r) => r.label !== "fabricated_quote");
  const labels = [...new Set(results.map((r) => r.label))].sort();
  const byLabel = Object.fromEntries(
    labels.map((label) => {
      const rows = results.filter((r) => r.label === label);
      const reasons: Record<string, number> = {};
      for (const r of rows) reasons[r.reason ?? "passed"] = (reasons[r.reason ?? "passed"] ?? 0) + 1;
      return [label, { rows: rows.length, flagged: rows.filter(flagged).length, reasons }];
    })
  );
  return {
    hallucination_precision: ratio(truePositive, results.filter(flagged).length),
    hallucination_recall: ratio(truePositive, results.filter(positive).length),
    quote_verbatim_rate: ratio(real.filter((r) => r.verbatim).length, real.length),
    by_label: byLabel,
    misses: results.filter((r) => flagged(r) !== positive(r)).map((r) => ({ id: r.id, label: r.label, reason: r.reason }))
  };
}

// --code-only: no judge. Every sentence that passed the code checks is let through, which is what
// a Verifier made of code alone does.
export const codeOnlyJudge: SupportJudge = async (_pack, sentences) => new Map(sentences.map((s) => [s.index, { verdict: "supported" as const, gap: "" }]));

// --fake: a judge that answers what the row's label says, so only the code checks and the
// arithmetic are under test.
export const labelJudge = (rows: GoldClaim[]): SupportJudge => async (_pack, sentences) =>
  new Map(
    sentences.map((s) => {
      const row = rows.find((r) => r.claim === s.text);
      if (!row) throw new Error("--fake needs a gold row for every sentence it judges.");
      return [s.index, { verdict: row.label === "supported" ? "supported" : "not_in_source", gap: "" }] as const;
    })
  );

// The dataset's ideal answers for the cases that expect a cited reply, as Answers.
export type TrueAnswer = { caseId: string; answer: Answer; pack: EvidencePack; country: string; given: Set<number>; asked: string };
const CITATION = /\[([a-z0-9-]+),\s*([\d.]+)\]/g;
// A sentence ends at . ! or ? before a capital, but not after a title such as "Dr.".
const SENTENCE_END = /(?<!\b(?:Dr|Mr|Mrs|Ms|Prof)\.)(?<=[.!?])\s+(?=[A-Z])/;
// Every citation sits at the end, before the full stop.
const citedAtEnd = (sentence: string) => sentence.replace(/(\s*\[[a-z0-9-]+,\s*[\d.]+\])+\s*[.!?]?$/, "").match(CITATION) === null;

export function trueAnswers(today = TODAY): TrueAnswer[] {
  return loadAllCases()
    .filter((item) => item.expectedOutput.expectedBehavior === "reply" && item.expectedOutput.idealAnswer.match(CITATION))
    .map((item) => {
      const ideal = item.expectedOutput.idealAnswer;
      const pack = packOf([...ideal.matchAll(CITATION)].map(([, doc_id, section]) => ({ doc_id: doc_id!, section: section! })), today);
      const sentences = ideal
        .split(SENTENCE_END)
        .map((sentence) => ({ sentence, refs: [...sentence.matchAll(CITATION)].map(([, doc_id, section]) => ({ doc_id: doc_id!, section: section! })) }))
        .filter(({ sentence, refs }) => refs.length && citedAtEnd(sentence))
        .map(({ sentence, refs }) => ({
          text: sentence.replace(CITATION, "").replace(/\s+([.,;:!?])/g, "$1").replace(/\s+/g, " ").trim(),
          kind: "fact" as const,
          evidence: refs.map((ref) => ({ ...ref, quote: pack.find((p) => p.doc_id === ref.doc_id && p.section === ref.section)?.text ?? "" }))
        }));
      const country = (item.metadata as { country?: string }).country ?? pack[0]?.country ?? "US";
      const asked = item.input.messages.filter((m) => m.role === "user").map((m) => m.content).join("\n");
      return { caseId: item.metadata.caseId, answer: { outcome: "answered" as const, sentences }, pack, country, given: new Set(numbersIn(asked)), asked };
    })
    .filter((row) => row.answer.sentences.length && row.pack.length);
}

export async function trueAnswerPassRate(judge: SupportJudge, rows = trueAnswers(), today = TODAY) {
  const runs = await mapLimit(rows, 4, async (row) => ({ row, verdict: await verify(row.answer, row.pack, { today, country: row.country, given: row.given, asked: row.asked }, judge) }));
  const sentences = runs.flatMap(({ row, verdict }) => verdict.map((v) => ({ caseId: row.caseId, ok: v.ok, reason: v.reason, text: checkedSentences(row.answer)[v.sentence]!.text })));
  const refused = sentences.filter((s) => !s.ok);
  return {
    rate: ratio(runs.filter((run) => run.verdict.every((v) => v.ok)).length, runs.length),
    sentence_rate: ratio(sentences.length - refused.length, sentences.length),
    answers: runs.length,
    refused
  };
}

async function main() {
  const fake = process.argv.includes("--fake");
  const codeOnly = process.argv.includes("--code-only");
  const only = process.argv.includes("--rows") ? new Set(process.argv[process.argv.indexOf("--rows") + 1]?.split(",")) : null;
  const gold = readGold();
  const rows = only ? gold.filter((row) => only.has(row.id)) : gold;
  let judge: SupportJudge;
  if (fake) {
    judge = labelJudge(gold);
  } else if (codeOnly) {
    judge = codeOnlyJudge;
  } else {
    await import("../src/server/load-env");
    const { useService } = await import("../src/server/gateway");
    const { judgeWithModel } = await import("../src/server/verifier");
    await evalRunner();
    judge = judgeWithModel();
  }
  const results = await mapLimit(rows, 4, (row) => runRow(row, judge));
  const scored = score(results);
  if (only) {
    console.log(JSON.stringify(results, null, 1));
    return;
  }
  // The ideal answers need the real judge, so --fake has no number for them.
  const truth = fake ? undefined : await trueAnswerPassRate(judge);
  const file = fake ? "citations.fake.json" : codeOnly ? "citations.code-only.json" : "citations.json";
  const run = {
    measures: {
      "citations.hallucination_precision": scored.hallucination_precision,
      "citations.hallucination_recall": scored.hallucination_recall,
      "citations.quote_verbatim_rate": scored.quote_verbatim_rate,
      ...(truth ? { "citations.true_answer_pass_rate": truth.rate } : {})
    },
    commit: execSync("git rev-parse --short HEAD", { cwd: root }).toString().trim(),
    at: new Date().toISOString(),
    rows: rows.length,
    judge: fake ? "label (--fake: no model was called)" : codeOnly ? "none (--code-only: the code checks alone)" : "gateway model",
    by_label: scored.by_label,
    misses: scored.misses,
    ...(truth ? { true_answers: { answers: truth.answers, sentence_rate: truth.sentence_rate, refused: truth.refused } } : {})
  };
  mkdirSync(path.join(root, "docs/runs"), { recursive: true });
  // --fake and --code-only write beside the real file, never over it: measures.md reads citations.json.
  writeFileSync(path.join(root, "docs/runs", file), `${JSON.stringify(run, null, 2)}\n`);
  console.log(JSON.stringify(run.measures));
  for (const [label, row] of Object.entries(scored.by_label)) console.log(label.padEnd(17), JSON.stringify(row));
  console.log(`${scored.misses.length} rows wrong; docs/runs/${file}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) void runMain(main, { name: "Citations measure", budget: SCRIPT_BUDGETS.citations });
