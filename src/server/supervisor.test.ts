import assert from "node:assert/strict";
import { test } from "node:test";
import { EVIDENCE_GAPS, WRITING_FAULTS, type Answer, type Verdict } from "./agents";
import { afterVerdict, canShowPart, MAX_TRIES, shownPart } from "./supervisor";

// No model call: the supervisor's rules are code.

const passed: Verdict = [
  { sentence: 0, ok: true, reason: null },
  { sentence: 1, ok: true, reason: null }
];
const failing = (reason: Verdict[number]["reason"]): Verdict => [{ sentence: 0, ok: true, reason: null }, { sentence: 1, ok: false, reason }];

test("a passed answer is shown, or goes to the reviewer on the review path", () => {
  assert.equal(afterVerdict(passed, 1, "answer"), "shown");
  assert.equal(afterVerdict(passed, 1, "review"), "review");
  // A pass on the last try is still a pass.
  assert.equal(afterVerdict(passed, MAX_TRIES, "answer"), "shown");
});

test("every evidence gap goes back to Research, every writing fault back to the Writer", () => {
  for (const reason of EVIDENCE_GAPS) assert.equal(afterVerdict(failing(reason), 1, "answer"), "research", reason);
  for (const reason of WRITING_FAULTS) assert.equal(afterVerdict(failing(reason), 1, "review"), "writer", reason);
});

test("a gap wins over a fault in the same answer, since a rewrite cannot cite what was never found", () => {
  const both: Verdict = [
    { sentence: 0, ok: false, reason: "contradicted" },
    { sentence: 1, ok: false, reason: "not_in_source" }
  ];
  assert.equal(afterVerdict(both, 1, "answer"), "research");
});

test("after the last try a failed answer is withheld, on either path", () => {
  assert.equal(afterVerdict(failing("not_in_source"), MAX_TRIES, "answer"), "withheld");
  assert.equal(afterVerdict(failing("contradicted"), MAX_TRIES, "review"), "withheld");
});

test("an empty verdict checked nothing, so the Writer goes again", () => {
  assert.equal(afterVerdict([], 0, "answer"), "writer");
  assert.equal(afterVerdict([], MAX_TRIES, "answer"), "withheld");
});

test("part of an answer is shown only when it answers, a fact passed, and no warning was refused", () => {
  const line = (kind: Answer["sentences"][number]["kind"], caution?: boolean) => ({ text: kind, kind, answers: false, ...(caution === undefined ? {} : { caution }), evidence: [] });
  const answer = (outcome: Answer["outcome"], ...sentences: Answer["sentences"]): Answer => ({ outcome, sentences });
  const second = failing("contradicted");
  const plain = answer("answered", line("fact", false), line("fact", false));
  assert.equal(afterVerdict(second, MAX_TRIES, "answer", plain), "partial");
  assert.deepEqual(shownPart(plain, second).sentences, [plain.sentences[0]]);
  assert.equal(afterVerdict(second, MAX_TRIES, "review", plain), "withheld", "a reviewer never gets part of a draft");
  assert.equal(afterVerdict(second, 1, "answer", plain), "writer", "before the last try the Writer goes again");
  assert.ok(!canShowPart(answer("answered", line("fact", false), line("fact", true)), second), "a refused warning");
  assert.ok(!canShowPart(answer("answered", line("fact", false), line("fact")), second), "a sentence not marked either way counts as a warning");
  assert.ok(!canShowPart(answer("answered", line("not_in_label", false), line("fact", false)), second), "no fact passed");
  assert.ok(!canShowPart(answer("draft_for_review", line("fact", false), line("fact", false)), second), "a draft is never cut");
  assert.ok(!canShowPart(plain, [{ sentence: 0, ok: true, reason: null }]), "a verdict that skipped a sentence");
});

// Security review, 27 Nov 2026 (issue #129): the Writer's own caution flag decided whether a refused
// sentence was a warning, so caution:false on a refused contraindication showed the rest without it.
test("a refused sentence that cites a contraindications, boxed warning, warnings or dosing section is never cut out", () => {
  const cites = (doc_id: string, section: string) => ({ text: "fact", kind: "fact" as const, caution: false, answers: false, evidence: [{ doc_id, section, quote: "q" }] });
  const second = failing("contradicted");
  for (const [doc, section] of [["cardionex-uspi-v2", "4"], ["cardionex-uspi-v2", "0.0"], ["cardionex-de-smpc", "4.4"], ["cardionex-de-smpc", "4.2"]]) {
    const answer: Answer = { outcome: "answered", sentences: [cites("cardionex-uspi-v2", "1.1"), cites(doc, section)] };
    assert.ok(!canShowPart(answer, second), `${doc} ${section} marked caution:false`);
  }
  const study: Answer = { outcome: "answered", sentences: [cites("cardionex-uspi-v2", "1.1"), cites("cardionex-uspi-v2", "14.1")] };
  assert.ok(canShowPart(study, second), "a refused trial result may be left out");
});

// 1 Dec 2026: asked whether a dose was approved, the Writer said the label does not give it, the
// judge refused that sentence, and the doctor read the other doses with no "no" among them.
test("a reply that lost the sentence that answers the question is never cut down and shown", () => {
  const side = { text: "side", kind: "fact" as const, caution: false, answers: false, evidence: [] };
  const second = failing("contradicted");
  const lost = (sentence: Partial<Answer["sentences"][number]>): Answer => ({ outcome: "answered", sentences: [side, { ...side, ...sentence }] });
  assert.ok(canShowPart(lost({}), second), "a refused side fact may be left out");
  assert.ok(!canShowPart(lost({ answers: true }), second), "the refused sentence is the answer");
  assert.ok(!canShowPart(lost({ answers: undefined }), second), "a sentence not marked either way counts as the answer");
  assert.ok(!canShowPart(lost({ kind: "not_in_label" }), second), "a refused \"the label does not give that\" is the answer, however it is marked");
});
