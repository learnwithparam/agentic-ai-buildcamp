import { EVIDENCE_GAPS, type Verdict, type VerdictReason } from "./agents";

// The supervisor's rules (docs/adr/0001-desk-agents.md). They are code, not a model: each is a
// function of what the agents returned, so a unit test covers every branch.

// How many times the Writer may answer one question before the reply is withheld.
export const MAX_TRIES = 2;

export type AfterVerdict = "shown" | "review" | "research" | "writer" | "withheld";

const isEvidenceGap = (reason: VerdictReason | null) => reason !== null && (EVIDENCE_GAPS as readonly string[]).includes(reason);

// Who runs after the Verifier. A passed answer is shown, or goes to the human reviewer on the
// review path. A failed one goes back for evidence when any sentence lacked it, since a rewrite
// cannot cite what was never found; otherwise back to the Writer with the faults. After
// MAX_TRIES answers the reply is withheld.
export function afterVerdict(verdict: Verdict, tries: number, path: "answer" | "review"): AfterVerdict {
  const failed = verdict.filter((item) => !item.ok);
  if (!failed.length) return path === "review" ? "review" : "shown";
  if (tries >= MAX_TRIES) return "withheld";
  return failed.some((item) => isEvidenceGap(item.reason)) ? "research" : "writer";
}
