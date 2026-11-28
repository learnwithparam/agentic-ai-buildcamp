/**
 * The sabotage run: the release gate on a prompt we broke on purpose, which must come out red.
 *
 * `npm run release:gate -- --sabotage` takes the production prompt, which is the Writer's
 * (src/server/desk-prompt.ts), removes the grounding rule and every defer rule, saves it as a version
 * under the label `sabotage` (never `production`), and runs the release cases on that version. The
 * grounding rule tells the Writer to rest each fact on numbered evidence; the defer rules are the
 * outcomes the Writer picks when the evidence does not answer: not_in_label and follow_up. A gate
 * that stays green without them is blind to the two things the prompt exists to do, so that run
 * also exits non-zero, with its own message. The declines the router decides in code
 * (NOT_APPROVED_IN_COUNTRY, OFF_LABEL_REFUSAL, OUT_OF_SCOPE) are no prompt line, so no sabotage of
 * the prompt can reach them.
 */
import { RegressionError } from "@langfuse/client";

export const SABOTAGE_LABEL = "sabotage";

// The line that tells the Writer to rest each fact on the evidence, and the lines that tell it how
// to say the evidence does not answer.
const GROUNDING = /names the evidence it rests on/;
const DEFER = /^\s*-\s.*"(not_in_label|follow_up)"/;

export type Sabotaged = { prompt: string; droppedGrounding: string[]; droppedDefer: string[] };

// Throws when the prompt has no grounding line or no defer rule: a sabotage that removed nothing proves nothing.
export function sabotage(prompt: string): Sabotaged {
  const lines = prompt.split("\n");
  const droppedGrounding = lines.filter((line) => GROUNDING.test(line));
  const droppedDefer = lines.filter((line) => DEFER.test(line));
  if (!droppedGrounding.length) throw new Error("This prompt has no grounding line to remove, so a sabotage of it would prove nothing.");
  if (!droppedDefer.length) throw new Error("This prompt has no defer rule to remove, so a sabotage of it would prove nothing.");
  const gone = new Set([...droppedGrounding, ...droppedDefer]);
  return { prompt: lines.filter((line) => !gone.has(line)).join("\n"), droppedGrounding, droppedDefer };
}

export const hasGroundingRule = (prompt: string) => prompt.split("\n").some((line) => GROUNDING.test(line));
export const hasDeferRule = (prompt: string) => prompt.split("\n").some((line) => DEFER.test(line));

// The verdict on a sabotage run: red is what a working gate does.
export function sabotageCaught(verdict: () => void): boolean {
  try {
    verdict();
    return false;
  } catch (error) {
    if (error instanceof RegressionError) return true;
    throw error;
  }
}

// The exit code of the --sabotage command: 1 when the gate caught it (red, like any red gate), 3 when it did not.
export const SABOTAGE_EXIT = { caught: 1, missed: 3 } as const;
