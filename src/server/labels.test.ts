import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LABEL_SECTIONS,
  approvalStatus,
  approvedCountries,
  checkInteraction,
  labelVersions,
  readSection,
  searchLabels,
  trialResults
} from "./labels";

// Lesson 11. Search scores only the documents it is given; which ones a doctor may read is
// OpenFGA's answer, tested against the real server in src/server/permissions.test.ts.

test("search never returns a document outside the readable set", () => {
  const readable = new Set(["cardionex-uspi-v2"]);
  const hits = searchLabels("CardioNex dose NeuroVex dizziness", readable, LABEL_SECTIONS.length);
  assert.ok(hits.length > 0);
  assert.deepEqual([...new Set(hits.map((hit) => hit.docId))], ["cardionex-uspi-v2"]);
  assert.deepEqual(searchLabels("CardioNex starting dose", new Set()), []);
});

test("the desk rules know where each company has text in force", () => {
  assert.deepEqual(approvedCountries("pharma_a"), ["DE", "JP", "US"]);
  assert.deepEqual(approvedCountries("pharma_b"), ["JP", "US"]);
});

// Fix 0. The label lookups, on the real label files. The readable sets stand in for OpenFGA's
// can_read_abroad answer: every document of one company, in every country.
const companyDocs = (tenantId: string) => new Set(LABEL_SECTIONS.filter((s) => s.tenantId === tenantId).map((s) => s.docId));
const pharmaA = companyDocs("pharma_a");
const pharmaB = companyDocs("pharma_b");

test("label_versions says which US label is in force and why the others are not", () => {
  const versions = labelVersions("CardioNex", "US", pharmaA);
  const byId = Object.fromEntries(versions.map((v) => [v.docId, v]));
  assert.equal(byId["cardionex-uspi-v2"].status, "active");
  assert.match(byId["cardionex-uspi-v1"].reason, /^replaced by cardionex-uspi-v2 on \d{4}-\d{2}-\d{2}$/);
  assert.equal(byId["cardionex-uspi-v3"].reason, "approved, in force from 2027-03-01");
  assert.ok(versions.every((v) => !v.docId.includes("trial") && !v.docId.includes("faq")));
});

test("approval_status reads the use sections of the label in force in that country", () => {
  const japan = approvalStatus("CardioNex", "JP", pharmaA);
  assert.equal(japan.docId, "cardionex-jp-label");
  assert.ok(japan.uses.some((s) => s.section === "3.1" && /LVEF of 40% or lower/.test(s.text)));
  assert.equal(approvalStatus("NeuroVex", "JP", pharmaB).docId, "neurovex-jp-label");
  assert.equal(approvalStatus("NeuroVex", "DE", pharmaB).approved, false);
});

test("check_interaction finds the section that names the drug, and says when none does", () => {
  const spiro = checkInteraction("CardioNex", "spironolactone", "US", pharmaA);
  assert.equal(spiro.named, true);
  assert.ok(spiro.sections.some((s) => s.docId === "cardionex-uspi-v2" && s.section === "7.1"));
  const other = checkInteraction("CardioNex", "metformin", "US", pharmaA);
  assert.equal(other.named, false);
  // Not named: every interaction section, so the desk can say the label does not mention it.
  assert.ok(other.sections.length > 0 && other.sections.every((s) => s.section.startsWith("7.") || /interaction/i.test(s.title)));
});

test("trial_results quotes the trial sections about the outcome, only for the asker's company", () => {
  const potassium = trialResults("CardioNex", "potassium", pharmaA);
  assert.equal(potassium[0]?.section, "3.4", "the section titled Potassium and Kidney Results comes first");
  assert.deepEqual(trialResults("CardioNex", "potassium", pharmaB), []);
});

test("read_section returns full text only for a readable document", () => {
  assert.match(readSection("neurovex-uspi-v1", "2.3", pharmaB)?.text ?? "", /25mg twice daily/);
  assert.equal(readSection("neurovex-uspi-v1", "2.3", pharmaA), undefined);
});

// S7. A label's versions belong together because they share an SPL set id (data/hcp/history), the
// id FDA gives one label across every version, never because their document ids end in -v1, -v2.
test("a label's versions are one family by their SPL set id, not by how their ids are spelled", async () => {
  const { familyOf } = await import("./labels");
  const { readFileSync, readdirSync } = await import("node:fs");
  const dir = new URL("../../data/hcp/history/", import.meta.url);
  for (const name of readdirSync(dir)) {
    const history = JSON.parse(readFileSync(new URL(name, dir), "utf8")) as { setid: string; versions: Array<{ doc_id: string }> };
    for (const { doc_id } of history.versions) assert.equal(familyOf(doc_id), history.setid, doc_id);
  }
  // A document with no SPL history (a trial, the FAQ, a draft) is a family of its own.
  assert.equal(familyOf("cardionex-draft-2024"), "cardionex-draft-2024");
  assert.notEqual(familyOf("cardionex-uspi-v2"), familyOf("cardionex-draft-2024"));
});

test("no source file reads a label family or kind from how a document id is spelled", async () => {
  const { spawnSync } = await import("node:child_process");
  // git grep exits 1 when nothing matches, so the output, not the exit code, is the finding.
  const hits = spawnSync("git", ["grep", "-n", "-F", "-e", String.raw`-v\d+`, "-e", "(uspi|smpc|label", "--", "src", "scripts", ":!*.test.ts"], { encoding: "utf8" }).stdout;
  assert.equal(hits, "", `a version suffix read as a family:\n${hits}`);
});
