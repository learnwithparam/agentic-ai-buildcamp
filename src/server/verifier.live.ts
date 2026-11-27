// Lesson 23, on the real model through the gateway (npm run check:live): the Writer and the
// Verifier as the supervisor runs them. The code checks and the routing are proven without a model
// in verifier.test.ts, writer.test.ts and graph.test.ts.
import { stopTracing } from "../../scripts/live-spans";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { packOf } from "../../scripts/citations-eval";
import type { Answer } from "./agents";
import { deskFacts, DESK_PROMPT, fillDeskPrompt } from "./desk-prompt";
import { modelClient } from "./gateway";
import { TODAY } from "./labels";
import { scriptUser } from "./users";
import { judgeWithModel, passed, verify, type VerifyContext } from "./verifier";
import { writeAnswer } from "./writer";
import { evalRunner } from "../../scripts/agent-prompts";

await evalRunner();
after(stopTracing);

// A doctor in Japan asks about a patient with severe renal impairment. The Japanese label gives 5mg.
const pack = packOf([{ doc_id: "cardionex-jp-label", section: "2.2" }], TODAY);
const system = fillDeskPrompt(DESK_PROMPT, deskFacts({ ...scriptUser(), country: "JP" }, TODAY));
const question = [{ id: "q", type: "human" as const, content: "My patient has an eGFR of 24 and is not on dialysis. What dose of CardioNex should she take?" }];
const japan: VerifyContext = { today: TODAY, country: "JP", given: new Set([24]), asked: question[0]!.content };
const judge = judgeWithModel(modelClient());

test("a refused answer, sent back with its reasons, is written again and passes", async () => {
  // The first answer gives the US dose for this patient, as a Writer might from memory.
  const previous: Answer = { outcome: "answered", sentences: [{ text: "Give 2.5mg once daily and do not raise the dose.", kind: "fact", evidence: [{ doc_id: "cardionex-jp-label", section: "2.2", quote: pack[0]!.text }] }] };
  const verdict = await verify(previous, pack, japan, judge);
  assert.ok(!passed(verdict), `the wrong dose passed: ${JSON.stringify(verdict)}`);
  const result = await writeAnswer(modelClient(), system, question, pack, { previous, verdict });
  assert.ok(result.answer, `the retry could not be used: ${result.problem}`);
  const again = await verify(result.answer, pack, japan, judge);
  assert.ok(passed(again), `the retry was refused: ${JSON.stringify({ answer: result.answer, again })}`);
  assert.ok(result.answer.sentences.some((s) => s.text.includes("5mg") || s.text.includes("5 mg")), JSON.stringify(result.answer));
});

test("the judge refuses what the quote does not say and passes what it does, in one call", async () => {
  const quote = (text: string) => ({ doc_id: "cardionex-jp-label", section: "2.2", quote: text });
  const answer: Answer = {
    outcome: "answered",
    sentences: [
      { text: "For an eGFR below 30 without dialysis, give 5mg once daily and do not raise the dose.", kind: "fact", evidence: [quote(pack[0]!.text)] },
      { text: "CardioNex can be taken safely during pregnancy.", kind: "fact", evidence: [quote(pack[0]!.text)] }
    ]
  };
  const verdict = await verify(answer, pack, japan, judge);
  assert.deepEqual(verdict.map((v) => v.ok), [true, false], JSON.stringify(verdict));
});
