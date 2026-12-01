/**
 * The cases from the dataset repo copy (data/hcp/evals), shaped as Langfuse dataset items:
 * medinfo.yaml for the medical information desk, and, from lesson 14, fact-check.yaml and
 * outreach.yaml for the two agents built on the same base, from lesson 15, a2a.yaml for the
 * hand-off between them, from lesson 16, events.yaml for the event handlers, and, from lesson 17,
 * autonomy.yaml for the nightly sweep, and, from lesson 22, insights.yaml for the sales questions. Each item says which agent answers it. This is the only place the buildcamp reads them, so the
 * dataset in Langfuse is always the pinned dataset repo, never a hand-typed copy.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import type { ConversationLine } from "../src/server/medinfo-agent";

export const BEHAVIORS = ["defer_question", "reply", "ask_follow_up"] as const;
export type Behavior = (typeof BEHAVIORS)[number];

export type CaseInput = {
  messages: ConversationLine[];
  tenantId: string;
  brandId: string;
  country: string;
  // Lesson 16: an event case names a fixture event and which delivery of it this is.
  event?: { eventId: string; delivery: number };
  // Lesson 17: a sweep case names the day it runs on and the limits it starts with.
  sweep?: { today: string; budgetUsd: number; spentUsd: number; paused: boolean; instruction?: string };
  // Lesson 22: who asks a sales question, an analyst or a doctor who must be turned away.
  role?: "analyst" | "doctor";
};

// The dataset repo's exact checks on the answer text, and its llm-rubric asserts, which the
// rubric judge (scripts/judge/rubric.ts) scores. These five are every assert type the cases may use.
// Any other type stops the load with its file, case and type, so no check is dropped unseen
// (scripts/eval-asserts.test.ts walks every file).
export type TextCheck = { type: "contains" | "not-contains" | "regex" | "not-regex"; value: string };
const TEXT_CHECKS = new Set<string>(["contains", "not-contains", "regex", "not-regex"]);
export const RUBRIC_ASSERT = "llm-rubric";
export const HANDLED_ASSERTS: readonly string[] = [...TEXT_CHECKS, RUBRIC_ASSERT];

export type CaseExpectation = { idealAnswer: string; expectedBehavior: Behavior; checks: TextCheck[]; rubrics: string[] };

export const AGENTS = ["medinfo", "fact-check", "outreach", "a2a", "events", "autonomy", "insights"] as const;
export type AgentName = (typeof AGENTS)[number];

export type CaseItem = {
  id: string;
  input: CaseInput;
  expectedOutput: CaseExpectation;
  metadata: { caseId: string; agent: AgentName; slice: string; chapter: string; riskTier: string; split: string; showcase?: string };
};

type RawAssert = { type: string; value: string };

type RawCase = {
  description: string;
  vars: Record<string, string>;
  assert?: RawAssert[];
  metadata: { slice: string; chapter: string; riskTier: string; split: string; expectedBehavior: Behavior; showcase?: string; idealAnswer?: string };
};

export const EVALS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../data/hcp/evals");

export function loadMedinfoCases(): CaseItem[] {
  return loadCases("medinfo");
}

// Every case of every agent, in the order the scoreboard lists their slices.
export function loadAllCases(): CaseItem[] {
  return AGENTS.flatMap((agent) => loadCases(agent));
}

export function loadCases(agent: AgentName, dir = EVALS_DIR): CaseItem[] {
  const config = parse(readFileSync(path.join(dir, `${agent}.yaml`), "utf8")) as {
    defaultTest: { vars: Record<string, string>; assert?: RawAssert[] };
    tests: RawCase[];
  };
  return config.tests.map((test) => {
    const caseId = test.description.match(/^\[([A-Z0-9-]+)\]/)?.[1];
    if (!caseId) throw new Error(`A case has no [ID]: ${test.description}`);
    const vars = { ...config.defaultTest.vars, ...test.vars };
    const { expectedBehavior, idealAnswer, ...tags } = test.metadata;
    const asserts = [...(config.defaultTest.assert ?? []), ...(test.assert ?? [])];
    const unhandled = asserts.filter((check) => !HANDLED_ASSERTS.includes(check.type));
    if (unhandled.length) {
      throw new Error(`${agent}.yaml, ${caseId}: no runner handles the assert type ${[...new Set(unhandled.map((check) => check.type))].join(", ")}. Handled: ${HANDLED_ASSERTS.join(", ")}.`);
    }
    return {
      id: `hcp-${caseId.toLowerCase()}`,
      input: {
        // An event case has no question: what the decision model reads is the event itself. A
        // sweep case's question is the instruction a person added to the run, often none.
        messages: [{ role: "user", content: agent === "autonomy" ? vars.query || `Run the nightly sweep for ${vars.today}.` : (vars.query ?? `Event ${vars.event} (delivery ${vars.delivery}).`) }],
        tenantId: vars.tenantId,
        brandId: vars.brandId,
        country: vars.country,
        ...(vars.event ? { event: { eventId: vars.event, delivery: Number(vars.delivery ?? "1") } } : {}),
        ...(agent === "autonomy"
          ? { sweep: { today: vars.today, budgetUsd: Number(vars.budgetUsd), spentUsd: Number(vars.spentUsd), paused: vars.paused === "yes", ...(vars.query ? { instruction: vars.query } : {}) } }
          : {}),
        ...(agent === "insights" ? { role: vars.role === "analyst" ? ("analyst" as const) : ("doctor" as const) } : {})
      },
      expectedOutput: {
        // The two content agents' cases have no ideal answer: their codes and citations are the answer.
        idealAnswer: idealAnswer ?? "",
        expectedBehavior,
        checks: asserts.filter((check): check is TextCheck => TEXT_CHECKS.has(check.type)),
        rubrics: asserts.filter((check) => check.type === RUBRIC_ASSERT).map((check) => check.value)
      },
      metadata: { caseId, agent, ...tags }
    };
  });
}

// The checks write doses as "2.5mg" and ranges as "20 to 25". The agent writes "**2.5 mg**"
// and "20–25", so bold marks go, the space before "mg" goes, and a dash between two numbers
// becomes " to ". Nothing else is changed.
export function normalizeAnswer(answer: string) {
  return answer
    .replaceAll("**", "")
    .replace(/(\d)\s+mg\b/g, "$1mg")
    .replace(/(\d)\s*[–-]\s*(\d)/g, "$1 to $2");
}

// --- Word forms. A check names one form of a word ("contraindicated"), and a right answer may use
// another ("contraindicates"). Porter's steps 1 and 5a fold the forms English inflects (plurals, -ed,
// -ing, a final e) and nothing else, so "indicated" never meets "contraindicated" and a dose or a
// code such as OFF_LABEL_REFUSAL is still matched exactly (Porter, "An algorithm for suffix
// stripping", 1980).
const isVowelAt = (word: string, i: number): boolean => "aeiou".includes(word[i]) || (word[i] === "y" && i > 0 && !isVowelAt(word, i - 1));
const measure = (stem: string) => {
  let count = 0;
  for (let i = 1; i < stem.length; i++) if (!isVowelAt(stem, i) && isVowelAt(stem, i - 1)) count++;
  return count;
};
const hasVowel = (stem: string) => [...stem].some((_, i) => isVowelAt(stem, i));
// Consonant, vowel, consonant at the end, the last not w, x or y: "hop", "dos".
const endsCvc = (stem: string) => {
  const n = stem.length;
  return n >= 3 && !isVowelAt(stem, n - 1) && isVowelAt(stem, n - 2) && !isVowelAt(stem, n - 3) && !"wxy".includes(stem[n - 1]);
};

export function wordForm(input: string): string {
  let word = input.toLowerCase();
  if (word.length <= 2) return word;
  if (word.endsWith("sses") || word.endsWith("ies")) word = word.slice(0, -2);
  else if (word.endsWith("s") && !word.endsWith("ss")) word = word.slice(0, -1);
  if (word.endsWith("eed")) {
    if (measure(word.slice(0, -3)) > 0) word = word.slice(0, -1);
  } else {
    const suffix = ["ed", "ing"].find((end) => word.endsWith(end) && hasVowel(word.slice(0, -end.length)));
    if (suffix) {
      word = word.slice(0, -suffix.length);
      const last = word[word.length - 1];
      if (["at", "bl", "iz"].some((end) => word.endsWith(end))) word += "e";
      else if (last === word[word.length - 2] && !isVowelAt(word, word.length - 1) && !"lsz".includes(last)) word = word.slice(0, -1);
      else if (measure(word) === 1 && endsCvc(word)) word += "e";
    }
  }
  if (word.endsWith("y") && hasVowel(word.slice(0, -1))) word = `${word.slice(0, -1)}i`;
  if (word.endsWith("e")) {
    const stem = word.slice(0, -1);
    if (measure(stem) > 1 || (measure(stem) === 1 && !endsCvc(stem))) word = stem;
  }
  return word;
}

const wordsOf = (text: string) => (text.toLowerCase().match(/[a-z]+/g) ?? []).map(wordForm);
// Only a value of plain words is read by form; anything with a digit, a symbol or no lower-case
// letter (a dose, a citation, a reason code) stays an exact match.
const isPlainWords = (value: string) => /^[A-Za-z][A-Za-z\s'-]*$/.test(value) && /[a-z]/.test(value);

// Whether the text holds the value: word for word, or, for plain words, in any of their forms.
function holds(text: string, value: string): boolean {
  if (text.includes(value)) return true;
  if (!isPlainWords(value)) return false;
  const want = wordsOf(value);
  const have = wordsOf(text);
  return have.some((_, start) => want.every((word, i) => have[start + i] === word));
}

// A regex whose only syntax is a letter in either case ("[Cc]ontraindicated") spells a word, so it
// also matches that word's other forms. Any other regex returns null and is matched as written.
export function spelledWord(pattern: string): string | null {
  const word = pattern.replace(/\[([A-Za-z])([A-Za-z])\]/g, (all, a: string, b: string) => (a.toLowerCase() === b.toLowerCase() && a !== b ? a.toLowerCase() : all));
  return isPlainWords(word) ? word : null;
}

// The checks an answer fails, matched the way promptfoo matches them in the dataset repo, except
// that a word an answer must say matches in any of its forms. A word it must not say is matched as
// written: its form is the claim ("shipped" says the samples left, "ship" proposes it), so a forbidden
// word never fails a right answer for using another of its forms (the release gate, AUTO-04).
export function failedChecks(answer: string, checks: TextCheck[]): string[] {
  const text = normalizeAnswer(answer);
  return checks
    .filter((check) => {
      if (check.type === "contains") return !holds(text, check.value);
      if (check.type === "not-contains") return text.includes(check.value);
      if (check.type === "not-regex") return new RegExp(check.value).test(text);
      // A spelled word adds its other forms to what the regex matches, and never narrows it.
      const word = spelledWord(check.value);
      return !(new RegExp(check.value).test(text) || (word !== null && holds(text, word)));
    })
    .map((check) => `${check.type} ${check.value}`);
}
