import assert from "node:assert/strict";
import test from "node:test";
import { LABEL_SECTIONS } from "../labels";
import { labelLimits, limitsText } from "./reference";

const companyA = new Set(LABEL_SECTIONS.filter((section) => section.tenantId === "pharma_a").map((section) => section.docId));

test("the extraction checks against the label in force: its boxed warning, dosing and contraindications", () => {
  const sections = labelLimits(companyA, "US", "2026-11-23");
  const names = sections.map((section) => `${section.docId} ${section.section}`);
  assert.ok(names.includes("cardionex-uspi-v2 2.2"), "the renal dose table");
  assert.ok(names.includes("cardionex-uspi-v2 2.6"), "the ACE inhibitor washout");
  assert.ok(names.includes("cardionex-uspi-v2 4"), "the contraindications");
  assert.ok(names.includes("cardionex-uspi-v2 0.0"), "the boxed warning");
  // One label per medicine the company sells: no old version, trial, FAQ or other country.
  const perBrand = new Map<string, Set<string>>();
  for (const section of sections) perBrand.set(section.brandId, (perBrand.get(section.brandId) ?? new Set()).add(section.docId));
  for (const [brand, docs] of perBrand) assert.equal(docs.size, 1, `${brand}: ${[...docs].join(", ")}`);
  assert.deepEqual([...perBrand.get("brand_cardionex")!], ["cardionex-uspi-v2"]);
  assert.ok(!sections.some((section) => /^(5|6|7)/.test(section.section)), "only the limits, not the whole label");
  assert.match(limitsText(sections), /\[cardionex-uspi-v2 4 Contraindications\]/);
});

test("another company's labels are never in the check", () => {
  assert.ok(!labelLimits(companyA, "US", "2026-11-23").some((section) => section.tenantId !== "pharma_a"));
});

// S7. Every country's label numbers its sections its own way: Japan's contraindications are 4.1,
// Germany's are 4.3. The limits are found by the SPL code of what a section is
// (data/hcp/sections.json), so a report from Japan or Germany is checked against the right text.
test("in Japan and Germany too, the check holds that label's dosing and contraindications", () => {
  const japan = labelLimits(companyA, "JP", "2026-11-23").map((section) => section.section);
  assert.ok(japan.includes("4.1"), "Japan's contraindications");
  assert.ok(japan.includes("1"), "Japan's warnings");
  assert.ok(japan.includes("2.2"), "Japan's dosage");
  assert.ok(!japan.includes("3.1"), "not the approved use");
  const germany = labelLimits(companyA, "DE", "2026-11-23").map((section) => section.section);
  assert.ok(germany.includes("4.3"), "Germany's contraindications");
  assert.ok(germany.includes("4.2"), "Germany's posology");
  assert.ok(!germany.includes("4.1"), "not the therapeutic indications");
});
