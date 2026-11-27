import type OpenAI from "openai";
import { z } from "zod";
import { aiText, type ChatMessage } from "../shared/messages";
import { OUTCOMES, SENTENCE_KINDS, type Answer, type EvidencePack, type Verdict } from "./agents";
import { CLAIM_REASONS, quantities } from "./citations";
import { writerStage } from "./gateway";
import { checkedSentences, isVersionItem, quoteFrom, sentencesOf } from "./verifier";

// The Writer (docs/adr/0001-desk-agents.md). It has no tools: it reads the conversation and the
// EvidencePack Research found, and answers through one forced submit_answer call, so the answer
// is a typed Answer, never free text a regex has to repair. It names evidence by item and sentence
// number; code copies the quote, so a quote is the label's own words or nothing.

export const SUBMIT_ANSWER = "submit_answer";

// What the model fills in. The quote is not here: code builds it from the numbers.
export const writtenSchema = z.object({
  outcome: z.enum(OUTCOMES),
  sentences: z.array(
    z.object({
      text: z.string().min(1).describe("One sentence for the doctor, with no citation in it."),
      kind: z.enum(SENTENCE_KINDS).describe("letter: a greeting, sign-off or other line of a draft that states no fact."),
      caution: z.boolean().describe("true when the sentence warns against something, forbids it or says when to stop or not to use the medicine; false otherwise."),
      evidence: z
        .array(z.object({ item: z.number().int().describe("The evidence item, 1 for E1."), sentences: z.array(z.number().int()).describe("The numbers of its sentences that state the fact.") }))
        .describe("For a fact, the evidence it rests on. Empty for not_in_label and letter.")
    })
  ),
  question: z.string().optional().describe("The one question back to the doctor, for outcome follow_up.")
});
export type Written = z.infer<typeof writtenSchema>;

// The pack as the Writer reads it: each item numbered, its sentences numbered as sentencesOf cuts them.
export function numberedPack(pack: EvidencePack): string {
  if (!pack.length) return "No evidence was found.";
  return pack
    .map((item, i) => {
      const head = `E${i + 1} ${item.doc_id} section ${item.section} (${item.country}, status ${item.status}, effective ${item.effective_date})`;
      return `${head}\n${sentencesOf(item.text).map((sentence, n) => `(${n + 1}) ${sentence}`).join("\n")}`;
    })
    .join("\n\n");
}

// What a retry is told: its last answer and why each refused sentence was refused.
export type WriterFeedback = { previous: Answer; verdict: Verdict } | { previous: null; problem: string };

export function feedbackText(feedback: WriterFeedback, pack: EvidencePack): string {
  if (!feedback.previous) return `Your last reply could not be used: ${feedback.problem}. Call submit_answer.`;
  const { previous, verdict } = feedback;
  const refused = verdict.filter((each) => !each.ok).map((each) => {
    const text = checkedSentences(previous)[each.sentence]?.text ?? "";
    const why = `${each.reason ? CLAIM_REASONS[each.reason].model : "it was refused"}${each.gap ? ` (the checker: ${each.gap})` : ""}`;
    return `- "${text}": ${why}.${placesOf(text, pack)}`;
  });
  return `Your last answer was checked and these sentences were refused:\n${refused.join("\n")}\nWrite the answer again. Rest each fact on the evidence sentences that state it, say it as they say it, or leave it out.`;
}

// Where each number of a refused sentence is written in the pack, as "E2 (3)": code finds the
// places, and the Writer reads each one to choose the sentence that says what it claims.
function placesOf(sentence: string, pack: EvidencePack): string {
  const cut = pack.map((item) => sentencesOf(item.text).map((each) => quantities(each)));
  const lines = [...quantities(sentence)].flatMap((amount) => {
    const places = cut.flatMap((sentences, i) => sentences.flatMap((found, n) => (found.has(amount) ? [`E${i + 1} (${n + 1})`] : [])));
    return places.length ? [`${amount.replace(" ", "")} is written in ${places.join(", ")}`] : [];
  });
  return lines.length ? ` ${lines.join("; ")}.` : "";
}

// The conversation the Writer reads: the doctor's turns and the desk's earlier answers as text,
// then the evidence. Tool calls and results stay out: the pack is the one place evidence comes from.
export function writerMessages(system: string, messages: ChatMessage[], pack: EvidencePack, feedback?: WriterFeedback): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  const turns = messages.flatMap((message): OpenAI.Chat.Completions.ChatCompletionMessageParam[] => {
    if (message.type === "human") return [{ role: "user", content: message.content }];
    if (message.type === "ai") {
      const text = aiText(message);
      return text ? [{ role: "assistant", content: text }] : [];
    }
    return [];
  });
  const evidence = `Evidence found for the question above:\n\n${numberedPack(pack)}${feedback ? `\n\n${feedbackText(feedback, pack)}` : ""}`;
  return [{ role: "system", content: system }, ...turns, { role: "user", content: evidence }];
}

// The model's answer as an Answer: each item number becomes its document and section, and each
// list of sentence numbers the quote, copied by code. An item that is not in the pack keeps its
// number as the document, so the Verifier refuses it as unknown.
export function toAnswer(written: Written, pack: EvidencePack): Answer {
  return {
    outcome: written.outcome,
    question: written.question,
    sentences: written.sentences.map((sentence) => ({
      text: sentence.text.trim(),
      kind: sentence.kind,
      caution: sentence.caution,
      evidence: sentence.kind !== "fact" ? [] : sentence.evidence.map(({ item, sentences }) => {
        const found = pack[item - 1];
        return found ? { doc_id: found.doc_id, section: found.section, quote: quoteFrom(sentencesOf(found.text), sentences) } : { doc_id: `E${item}`, section: "", quote: "" };
      })
    }))
  };
}

// Why a written answer cannot go to the Verifier at all, or null.
export function unusable(answer: Answer): string | null {
  if (answer.outcome === "follow_up") return answer.question?.trim() ? null : "outcome follow_up needs a question";
  return answer.sentences.length ? null : `outcome ${answer.outcome} needs at least one sentence`;
}

export type WriterResult = { answer: Answer; problem: null } | { answer: null; problem: string };

// openai is the gateway's client, already wrapped for the trace by the caller.
export async function writeAnswer(openai: OpenAI, system: string, messages: ChatMessage[], pack: EvidencePack, feedback?: WriterFeedback): Promise<WriterResult> {
  const { $schema: _schema, ...parameters } = z.toJSONSchema(writtenSchema);
  const completion = await openai.chat.completions.create({
      temperature: 0,
      ...writerStage(),
      messages: writerMessages(system, messages, pack, feedback),
      tools: [{ type: "function", function: { name: SUBMIT_ANSWER, description: "Give the answer to the doctor.", parameters } }],
      tool_choice: { type: "function", function: { name: SUBMIT_ANSWER } }
    });
  const call = completion.choices[0]?.message.tool_calls?.find((each) => each.type === "function" && each.function.name === SUBMIT_ANSWER);
  if (!call || call.type !== "function") return { answer: null, problem: "no submit_answer call" };
  let written: Written;
  try {
    written = writtenSchema.parse(JSON.parse(call.function.arguments));
  } catch {
    return { answer: null, problem: "submit_answer did not match its schema" };
  }
  const answer = toAnswer(written, pack);
  const problem = unusable(answer);
  return problem ? { answer: null, problem } : { answer, problem: null };
}

// --- What the doctor reads, from a passed Answer.

// The fixed codes the desk has always written, so the dataset's checks and the review inbox read
// the outcome the same way they did before the Writer was typed.
export const NOT_IN_LABEL_CODE = "INSUFFICIENT_CONTEXT";
export const FOLLOW_UP_CODE = "ASK_FOLLOW_UP";

const bracket = (ref: { doc_id: string; section: string }) => (isVersionItem(ref) ? `[${ref.doc_id}, version record]` : `[${ref.doc_id}, ${ref.section}]`);

// A fact ends with one bracket per section it rests on, before its full stop.
function cited(sentence: Answer["sentences"][number]): string {
  if (sentence.kind !== "fact" || !sentence.evidence.length) return sentence.text;
  const refs = [...new Map(sentence.evidence.map((ref) => [`${ref.doc_id} ${ref.section}`, ref])).values()].map(bracket).join(" ");
  const end = /[.!?]$/.exec(sentence.text)?.[0] ?? ".";
  return `${sentence.text.replace(/[.!?]$/, "")} ${refs}${end}`;
}

export function renderAnswer(answer: Answer): string {
  if (answer.outcome === "follow_up") return `${FOLLOW_UP_CODE} ${answer.question?.trim() ?? ""}`.trim();
  const body = answer.sentences.map(cited).join(" ");
  return answer.outcome === "not_in_label" ? `${NOT_IN_LABEL_CODE} ${body}` : body;
}
