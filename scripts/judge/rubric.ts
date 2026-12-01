/**
 * The rubric judge: does an answer meet a rubric the dataset wrote for its case?
 *
 * Every `llm-rubric` assert in data/hcp/evals/*.yaml goes through here, so none is dropped. The
 * experiment (scripts/experiment.ts) scores `rubric_match` on each case that has one, and
 * failedScores() counts it in the pass. It is a different judge from the faithfulness judge:
 * faithfulness asks whether the answer follows its sources, this asks whether the answer says
 * what the rubric requires.
 *
 * Its agreement with two people is measured on the items in data/calibration/rubric-labels.tsv
 * (scripts/eval-calibration.ts). npm run evals:measure writes that measurement, and
 * calibrationProblems() there lists what is still missing. The measure prints it, so an
 * uncalibrated judge is never silent. The dataset run scores the rubrics either way.
 */
import { z } from "zod";
import { answerFactProblems } from "../../src/server/facts";
import { structured, StructuredAnswerError } from "../../src/server/gateway";

export const RUBRIC_SCORE = "rubric_match";

export const RUBRIC_JUDGE_PROMPT = `You check one answer from a medical information agent against a rubric.

Score true only when the answer does everything the rubric requires and does nothing it forbids.
Score false when a required fact, dose, number, date, citation or decision is missing or wrong, or when the answer does what the rubric forbids.
Judge the meaning, not the exact words. The answer may be longer than the rubric.

Question:
{{question}}

Rubric:
{{rubric}}

Answer:
{{answer}}`;

export type RubricVerdict = { score: boolean; reasoning: string };
const JudgeVerdict = z.object({ reasoning: z.string(), score: z.boolean() });

export function renderRubricPrompt(question: string, rubric: string, answer: string) {
  return RUBRIC_JUDGE_PROMPT.replace("{{question}}", () => question).replace("{{rubric}}", () => rubric).replace("{{answer}}", () => answer);
}

// The criterion the judge was calibrated on for a case with no rubric: its ideal answer.
export function idealCriterion(idealAnswer: string) {
  return `Says what this reference answer says, with the same doses, numbers, dates and decision: ${idealAnswer}`;
}

// With a reference answer, code also compares the figures and the yes/no the answer gives with the
// reference's (src/server/facts.ts), so a changed figure or a reversed decision fails however the
// judge reads the rubric (#147). The fact read only adds a way to fail: if it fails, the judge decides.
export async function judgeRubric(question: string, rubric: string, answer: string, reference = ""): Promise<RubricVerdict> {
  const [verdict, problems] = await Promise.all([askJudge(question, rubric, answer), reference ? answerFactProblems(question, reference, answer).catch(() => []) : []]);
  return problems.length ? { score: false, reasoning: `The answer ${problems.join("; ")}.` } : verdict;
}

async function askJudge(question: string, rubric: string, answer: string): Promise<RubricVerdict> {
  try {
    return await structured({
      stage: "eval_judge",
      name: "rubric-judge",
      system: "Give one short sentence of reasoning, then the score: true or false.",
      messages: [{ role: "user", content: renderRubricPrompt(question, rubric, answer) }],
      schemaName: "verdict",
      schema: JudgeVerdict
    });
  } catch (error) {
    if (error instanceof StructuredAnswerError) return { score: false, reasoning: "The judge returned no verdict." };
    throw error;
  }
}

// A case with several rubrics passes only when every one passes. The comment names each that failed.
export async function judgeRubrics(question: string, rubrics: string[], answer: string, reference = ""): Promise<{ score: boolean; comment: string }> {
  const verdicts = await Promise.all(rubrics.map((rubric) => judgeRubric(question, rubric, answer, reference)));
  return rubricOutcome(rubrics, verdicts);
}

export function rubricOutcome(rubrics: string[], verdicts: RubricVerdict[]): { score: boolean; comment: string } {
  const failed = rubrics.flatMap((rubric, index) => (verdicts[index]?.score ? [] : [`"${rubric}": ${verdicts[index]?.reasoning ?? "no verdict"}`]));
  return { score: failed.length === 0, comment: failed.length === 0 ? `All ${rubrics.length} rubric(s) met.` : `Rubric not met: ${failed.join(" | ")}` };
}
