import { z } from "zod";
import { structured, StructuredAnswerError } from "../gateway";
import { timed } from "../ops/meter";
import { definePrompt, readPrompt } from "../prompt-store";

// Lesson 20, step 4 of search_labels. Two searches find what is near the question; they cannot
// tell a section that answers it from one that only shares its words. "Can a patient have a
// live vaccine?" sits near the sections about other medicines, and no label here mentions
// vaccines: the search must say it has nothing, not return the nearest interaction section.
//
// So the chat model reads the question and every candidate, and grades each one, as PaperQA2
// does with its evidence. One call grades all of them, so a search costs one call, not thirty.
// The gateway has no reranking endpoint, and every model call goes through the gateway.

// source names the document, its medicine and its country. Without it a passage reads "2.5
// Discontinuation", and a question about stopping NeuroVex was graded as answered by CardioNex's.
// It also says from when the document is in force: on 2027-04-15 the March 2027 label halved the
// renal dose, and the FAQ and the 2026 formulary, which still give the old one, were ranked first.
// grades has one grade per passage. best lists the passages that answer (grade 2 or 3), most
// direct first, by their index in passages. Graded one at a time, nearly every relevant section
// got a 3, so the grade could not order them: measured, 25 of the 30 answers missing from the top
// 5 had been graded, and lost only on order. Ranking them side by side (as RankGPT does) orders
// them, in the same call.
// A question can state a wrong value: "approved at" a dose the label never gives. Measured on
// 2026-11-29, these scored recall@5 0.75, and once the grader returned nothing, so the desk would
// have called a label question out of label (issue #141). The section that gives the label's own
// value is the answer; the grade scale only said "states the number", and the asked number was not there.
// Written as a prompt rule, the model stretched it past values: on Claude the interactions list
// answered "does it interact with digoxin?", which no label names, and out_of_label_empty fell from
// 0.95 to 0.85 (30 Nov 2026). Asked as two facts in the same call, every grade loosened: recall@5
// fell to 0.909 and out_of_label_empty to 0.75 (30 Nov 2026). So the grader grades as strictly as it
// did before, and only when it finds no answer does a second, narrow call read the two facts:
// whether the question states a value, and which passages give the label's own value for it.
// Code lifts only those (liftStatedValue).
export type Grading = { grades: number[]; best: number[] };
export type Grader = (question: string, passages: Array<{ source: string; path: string; text: string }>) => Promise<Grading>;

export const GRADES = `3 states, in its own text, what the question asks for: the number, the yes or no, or the instruction.
2 states part of it, or the rule the answer depends on (a table, a limit, a contraindication).
1 is about the same subject, or gives background, but a doctor could not answer from it.
0 is about something else.`;

// checkpoint-sync:begin grader-prompt
export const GRADER_PROMPT = `You grade passages from medicine labels against one question from a doctor.
Grade every passage on its own, from its text only. A passage that only shares words with the question, or is about a nearby subject, is 1 or 0.
A passage about another medicine than the one the question asks about is 0.
When the question names a condition, substance, population or situation the answer depends on (a kidney problem, pregnancy, a child, another medicine), a passage that does not speak to it, in any words, is at most 1, even when it states the general rule. A word the answer does not depend on, such as "an adult" in a question about storage, changes no grade.
When the question names a trial, a payer, a formulary or the FAQ, the passages from that document that answer it are graded like any other. Only when two passages give different values for the same instruction (a dose, a limit, an interval) does the prescribing label (a document id with uspi, smpc or label in it) win: the other passage is at most 1, and among labels, the one in force from the latest date wins.
${GRADES}
Return one grade per passage, in the order given. Then, in best, list the numbers of the passages you graded 2 or 3, the one a doctor should read first at the start: the one that states the answer most directly.`;
// checkpoint-sync:end grader-prompt
export const GRADER = definePrompt("hcp-search-grade", GRADER_PROMPT);

const Graded = z.object({ grades: z.array(z.number().int().min(0).max(3)), best: z.array(z.number().int()) });

// A reply the desk cannot use: empty, not JSON, or the wrong shape (GradeReplyError), or a list of
// the wrong length (GradeCountError).
export class GradeReplyError extends Error {}
export class GradeCountError extends GradeReplyError {}

// A list of the wrong length is a broken answer, and guessing which grade belongs to which
// passage would cite the wrong section. Measured on 2026-11-26: 32 grades for 30 passages, once,
// 20 questions into a run. The schema pins the length and the request states it; if the model
// still miscounts, it is asked once more, and a second miscount fails the search. An empty reply is
// treated the same way. Measured on 2026-11-27: the grader returned no content once in an ops run.
export const retryOnMiscount = (once: Grader): Grader => async (question, passages) => {
  if (!passages.length) return { grades: [], best: [] };
  try {
    return await timed("search_grading", () => once(question, passages));
  } catch (error) {
    if (!(error instanceof GradeReplyError)) throw error;
    return timed("search_grading_retry", () => once(question, passages));
  }
};

// The model's grades as the desk uses them, or a GradeReplyError the caller may retry.
export function readGrades(reply: z.infer<typeof Graded>, count: number) {
  const { grades, best } = reply;
  if (grades.length !== count) throw new GradeCountError(`The grader returned ${grades.length} grades for ${count} passages.`);
  // best counts from 1, as the passages were numbered. A number that names no answering passage,
  // or names one twice, is dropped: the grades alone still decide what is an answer.
  const order = [...new Set(best.map((n) => n - 1))].filter((i) => (grades[i] ?? 0) >= 2);
  return { grades, best: order };
}

// One named grade per passage ("1" for the first), each required. On Claude the API does not
// enforce an array's minItems or maxItems: 31 and 28 grades came back for 30 passages in two runs on
// 30 Nov 2026, each ending the measure. Required properties are enforced, so the count holds.
export function gradeSchema(count: number) {
  const keys = Array.from({ length: count }, (_, i) => String(i + 1));
  return {
    type: "object",
    properties: {
      grades: {
        type: "object",
        properties: Object.fromEntries(keys.map((key) => [key, { type: "integer", enum: [0, 1, 2, 3] }])),
        required: keys,
        additionalProperties: false
      },
      best: { type: "array", items: { type: "integer" } }
    },
    required: ["grades", "best"],
    additionalProperties: false
  };
}

// The named grades as a list in passage order; a missing one is a broken reply.
export function gradesInOrder(named: Record<string, number>, count: number): number[] {
  return Array.from({ length: count }, (_, i) => {
    const grade = named[String(i + 1)];
    if (grade === undefined) throw new GradeCountError(`The grader gave no grade for passage ${i + 1} of ${count}.`);
    return grade;
  });
}

const NamedGrades = z.object({ grades: z.record(z.string(), z.number().int().min(0).max(3)), best: z.array(z.number().int()) });

const gradeOnce: Grader = async (question, passages) => {
  const prompt = await readPrompt(GRADER);
  const list = passages.map((passage, i) => `[${i + 1}] ${passage.source} > ${passage.path}\n${passage.text}`).join("\n\n");
  let reply: z.infer<typeof NamedGrades>;
  try {
    reply = await structured({
      stage: "grade",
      name: "search-grade",
      prompt: prompt.langfusePrompt,
      system: prompt.text,
      messages: [{ role: "user", content: `Question: ${question}\n\n${passages.length} passages, one grade for each number:\n\n${list}` }],
      schemaName: "grades",
      schema: {
        json: gradeSchema(passages.length),
        parse: (value: unknown) => NamedGrades.parse(value)
      }
    });
  } catch (error) {
    if (error instanceof StructuredAnswerError) throw new GradeReplyError(`The grader's reply was not a grade list: ${error.message}`);
    throw error;
  }
  return readGrades({ grades: gradesInOrder(reply.grades, passages.length), best: reply.best }, passages.length);
};

// The second look, only when no passage answers. It reads facts and never grades: code lifts the
// passages that state the label's own value, and only for a question that states a value.
// checkpoint-sync:begin stated-value-prompt
export const STATED_VALUE_PROMPT = `You read one question from a doctor and numbered passages from medicine labels, and record two facts with the facts tool. You never grade the passages.
checks_stated_value is true only when the question itself states a value for how the medicine is given (a dose, a strength, a schedule, a limit, an interval) and asks whether that value is right, approved or allowed. It is false for every other question: whether two things interact, whether a use, a patient group or a food is covered, a price, an efficacy figure, or a value the question asks for without stating one.
states_label_value lists the passages that state this medicine's own value for that same instruction, by number. It is empty when checks_stated_value is false.`;
// checkpoint-sync:end stated-value-prompt
export const STATED_VALUE = definePrompt("hcp-search-stated-value", STATED_VALUE_PROMPT);

const StatedValue = z.object({ checks_stated_value: z.boolean(), states_label_value: z.array(z.number().int()) });
export type StatedValueFacts = z.infer<typeof StatedValue>;

// A question that states a value (a dose, a schedule, an interval) and asks if it is right is
// answered by the passage that gives the label's own value for it: that passage is graded 3.
// Numbers count from 1, as the passages were numbered; one that names no passage is dropped.
export function liftStatedValue(grading: Grading, facts: StatedValueFacts): Grading {
  if (!facts.checks_stated_value) return grading;
  const lifted = new Set(facts.states_label_value.map((n) => n - 1));
  return { grades: grading.grades.map((grade, i) => (lifted.has(i) ? 3 : grade)), best: grading.best };
}

const readStatedValue = async (question: string, passages: Parameters<Grader>[1]): Promise<StatedValueFacts> => {
  const prompt = await readPrompt(STATED_VALUE);
  const list = passages.map((passage, i) => `[${i + 1}] ${passage.source} > ${passage.path}\n${passage.text}`).join("\n\n");
  return structured({
    stage: "grade",
    name: "search-stated-value",
    prompt: prompt.langfusePrompt,
    system: prompt.text,
    messages: [{ role: "user", content: `Question: ${question}\n\n${list}` }],
    schemaName: "facts",
    schemaDescription: "Record the facts of the question.",
    schema: {
      json: {
        type: "object",
        properties: { checks_stated_value: { type: "boolean" }, states_label_value: { type: "array", items: { type: "integer" } } },
        required: ["checks_stated_value", "states_label_value"],
        additionalProperties: false
      },
      parse: (value: unknown) => StatedValue.parse(value)
    }
  });
};

const strictGrades = retryOnMiscount(gradeOnce);

export const gradePassages: Grader = async (question, passages) => {
  const grading = await strictGrades(question, passages);
  if (!passages.length || grading.grades.some((grade) => grade >= 2)) return grading;
  return liftStatedValue(grading, await timed("search_stated_value", () => readStatedValue(question, passages)));
};
