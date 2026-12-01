import { EVIDENCE_GAPS, type Answer, type Verdict, type VerdictReason } from "./agents";
import { sectionCode, SPL } from "./labels";

// The supervisor's rules (docs/adr/0001-desk-agents.md). They are code, not a model: each is a
// function of what the agents returned, so a unit test covers every branch.

// How many times the Writer may answer one question before the reply is withheld.
export const MAX_TRIES = 2;

export type AfterVerdict = "shown" | "review" | "research" | "writer" | "partial" | "withheld";

const isEvidenceGap = (reason: VerdictReason | null) => reason !== null && (EVIDENCE_GAPS as readonly string[]).includes(reason);

// Who runs after the Verifier. A passed answer is shown, or goes to the human reviewer on the
// review path. A failed one goes back for evidence when any sentence lacked it, since a rewrite
// cannot cite what was never found; otherwise back to the Writer with the faults. After
// MAX_TRIES answers, the sentences that passed are shown when that is safe (canShowPart), and
// otherwise the reply is withheld.
export function afterVerdict(verdict: Verdict, tries: number, path: "answer" | "review", answer?: Answer): AfterVerdict {
  // An empty verdict checked nothing, so it shows nothing.
  const failed = verdict.length ? verdict.filter((item) => !item.ok) : [{ ok: false, reason: null }];
  if (!failed.length) return path === "review" ? "review" : "shown";
  if (tries >= MAX_TRIES) return path === "answer" && answer && canShowPart(answer, verdict) ? "partial" : "withheld";
  return failed.some((item) => isEvidenceGap(item.reason)) ? "research" : "writer";
}

// 27 Nov 2026: a doctor asked about a missed dose and the maximum dose. The missed-dose sentences
// passed both tries, but one maximum-dose sentence failed both, so the whole reply was withheld.
// That reply is still withheld, since a maximum dose is a dosing limit; a refused sentence on a
// trial result or how the medicine works may be left out. Part of an answer may be shown only when: it answers (no draft, follow-up or not_in_label reply,
// and never on the review path), at least one fact passed, no refused sentence is the answer itself, and no refused sentence is one the
// Writer marked as a warning or a "do not", or that cites a section the label itself holds as a
// limit, since leaving out a warning changes what the rest means. The label's own section codes
// decide the second, so a Writer that marks a refused contraindication caution:false (issue #129)
// cannot cut it out.
const CAUTION_CODES: readonly string[] = [SPL.boxedWarning, SPL.contraindications, SPL.warnings, SPL.dosage];
const isCaution = (sentence: Answer["sentences"][number] | undefined) =>
  sentence?.caution !== false || sentence.evidence.some((item) => CAUTION_CODES.includes(sectionCode(item.doc_id, item.section) ?? ""));

// 1 Dec 2026: asked whether a dose was approved, the Writer's "the label does not give it" was
// refused, and the rest was shown with no "no" in it. A reply that lost its answer is withheld:
// the Writer marks the sentences that answer, an unmarked one counts, and a refused not_in_label
// sentence always counts.
const isAnswer = (sentence: Answer["sentences"][number] | undefined) => sentence?.answers !== false || sentence.kind === "not_in_label";

export function canShowPart(answer: Answer, verdict: Verdict): boolean {
  if (answer.outcome !== "answered" || verdict.length !== answer.sentences.length) return false;
  const passedFact = verdict.some((item) => item.ok && answer.sentences[item.sentence]?.kind === "fact");
  const needed = verdict.some((item) => !item.ok && (isCaution(answer.sentences[item.sentence]) || isAnswer(answer.sentences[item.sentence])));
  return passedFact && !needed;
}

// The answer with only its passed sentences.
export function shownPart(answer: Answer, verdict: Verdict): Answer {
  const passed = new Set(verdict.filter((item) => item.ok).map((item) => item.sentence));
  return { ...answer, sentences: answer.sentences.filter((_sentence, i) => passed.has(i)) };
}
