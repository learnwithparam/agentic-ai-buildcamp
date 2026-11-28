import { inForceDocuments, isLabel, LABEL_SECTIONS, type LabelSection } from "../labels";

// Two special situations depend on the label, not on the message: a dose above what the label
// allows for this patient (Wrong dose), and a medicine the label says must not be given with it or
// inside its washout (Exposure to contraindicated drug). A case processor checks a report against
// the company's reference safety information; the extraction gets the same sections to check with.
// Measured on 2026-11-26 before this: "an eGFR of 25 who was left on NeuroVex 50 mg twice daily"
// and "started on CardioNex 24 hours after his last lisinopril" were both coded with no situation.

// The boxed warning, every dosing section, and the contraindications, by their SPL section codes:
// the numbers differ by country (contraindications are 4 in the US, 4.1 in Japan, 4.3 in Germany).
const BOXED_WARNING = "34066-1";
const DOSAGE = "34068-7";
const CONTRAINDICATIONS = "34070-3";
const LIMITS = (section: LabelSection) => [BOXED_WARNING, DOSAGE, CONTRAINDICATIONS].includes(section.code ?? "");

export function labelLimits(readable: ReadonlySet<string>, country: string, today: string): LabelSection[] {
  const docs = inForceDocuments(new Set([...readable].filter((id) => isLabel(id))), today);
  return LABEL_SECTIONS.filter((section) => docs.has(section.docId) && section.country === country.toUpperCase() && LIMITS(section));
}

export function limitsText(sections: LabelSection[]): string {
  return sections.map((section) => `[${section.docId} ${section.section} ${section.title}]\n${section.text}`).join("\n\n");
}
