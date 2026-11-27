import assert from "node:assert/strict";
import { test } from "node:test";
import { packOf } from "../../scripts/citations-eval";
import type { Answer } from "./agents";
import { TODAY } from "./labels";
import { sentencesOf } from "./verifier";
import { feedbackText, numberedPack, renderAnswer, toAnswer, unusable, writerMessages } from "./writer";

// The Writer's code: what it reads, how its numbers become quotes, and what the doctor reads. The
// model call itself is proven in verifier.live.ts.
const pack = packOf([{ doc_id: "cardionex-jp-label", section: "2.2" }], TODAY);
const cut = sentencesOf(pack[0]!.text);

test("the Writer reads each item and each of its sentences by number", () => {
  const text = numberedPack(pack);
  assert.match(text, /^E1 cardionex-jp-label section 2\.2 \(JP, status active/);
  assert.ok(text.includes(`(1) ${cut[0]}`));
  assert.equal(numberedPack([]), "No evidence was found.");
});

test("code copies the quote from the numbers, and an item not in the pack stays unknown", () => {
  const answer = toAnswer(
    {
      outcome: "answered",
      sentences: [
        { text: " Start at 10mg once daily. ", kind: "fact", evidence: [{ item: 1, sentences: [1] }, { item: 4, sentences: [1] }] },
        { text: "The label gives no child dose.", kind: "not_in_label", evidence: [{ item: 1, sentences: [2] }] }
      ]
    },
    pack
  );
  assert.deepEqual(answer.sentences[0], {
    text: "Start at 10mg once daily.",
    kind: "fact",
    evidence: [{ doc_id: "cardionex-jp-label", section: "2.2", quote: cut[0] }, { doc_id: "E4", section: "", quote: "" }]
  });
  assert.deepEqual(answer.sentences[1]!.evidence, [], "a not_in_label sentence rests on nothing");
});

test("an answer with nothing to show is sent back, not checked", () => {
  assert.equal(unusable({ outcome: "follow_up", sentences: [] }), "outcome follow_up needs a question");
  assert.equal(unusable({ outcome: "answered", sentences: [] }), "outcome answered needs at least one sentence");
  assert.equal(unusable({ outcome: "follow_up", sentences: [], question: "What is her eGFR?" }), null);
});

test("the doctor reads each fact with its sections, and the outcome as the desk's fixed code", () => {
  const ref = { doc_id: "cardionex-jp-label", section: "2.2", quote: "q" };
  const answer: Answer = {
    outcome: "answered",
    sentences: [
      { text: "Start at 10mg once daily.", kind: "fact", evidence: [ref, ref] },
      { text: "It took effect on March 1, 2027", kind: "fact", evidence: [{ doc_id: "cardionex-uspi-v3", section: "version", quote: "q" }] }
    ]
  };
  assert.equal(renderAnswer(answer), "Start at 10mg once daily [cardionex-jp-label, 2.2]. It took effect on March 1, 2027 [cardionex-uspi-v3, version record].");
  assert.equal(renderAnswer({ outcome: "follow_up", sentences: [], question: "What is her eGFR?" }), "ASK_FOLLOW_UP What is her eGFR?");
  assert.equal(renderAnswer({ outcome: "not_in_label", sentences: [{ text: "The label gives no child dose.", kind: "not_in_label", evidence: [] }] }), "INSUFFICIENT_CONTEXT The label gives no child dose.");
});

test("a retry is told each refused sentence and why, and the evidence comes after the conversation", () => {
  const previous: Answer = { outcome: "answered", sentences: [{ text: "Start at 15mg.", kind: "fact", evidence: [] }, { text: "Take it daily.", kind: "fact", evidence: [] }] };
  const text = feedbackText({ previous, verdict: [{ sentence: 0, ok: false, reason: "number_not_in_quote" }, { sentence: 1, ok: true, reason: null }] });
  assert.match(text, /"Start at 15mg\.": /);
  assert.doesNotMatch(text, /Take it daily/);
  const messages = writerMessages("SYSTEM", [{ id: "q", type: "human", content: "Dose?" }], pack, { previous: null, problem: "no submit_answer call" });
  assert.deepEqual(messages.map((m) => m.role), ["system", "user", "user"]);
  assert.match(String(messages[2]!.content), /^Evidence found for the question above:[\s\S]*no submit_answer call/);
});
