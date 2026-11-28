# ADR 0002: teach by failure: each lesson ships a naive version, measures how it fails, then fixes it

Status: accepted, 28 Nov 2026. Keeps ADR 0001: the graph, the code supervisor, the agents and their contracts.

## The problem this fixes

The course is meant to teach engineering judgement: an agent fails, we see why, we fix the cause,
and we measure the fix. What we built teaches the opposite. Every lesson had to pass every case, so
every failure got a patch fitted to that case: a date spelling, a table rule, a prompt line naming a
medicine. After enough patches nobody can see the idea. A student copies the patches and learns
nothing they can use on their own data.

The root cause is one number. `scripts/release-gate.ts` has `THRESHOLD = 1`: 22 of 22 or red. With
that bar, an honest failure looks like a bug to hide, when it is the lesson.

## The decision

### 1. Every lesson has the same arc

1. **Naive.** It is built the simplest way a capable engineer would try first.
2. **Measure.** It runs on the dataset, and the page shows the real score and the failing cases.
3. **Why.** Error analysis puts each failing case into a failure mode, with the trace that shows it.
4. **Fix.** The one design change that removes that mode: a pattern, never a rule for one case.
5. **Measure again.** We see what moved, and what is still red. What is still red is named, along
   with the lesson that fixes it, or it is left as a known limit.

A red case in an early lesson is expected. It is the reason the next lesson exists. No code or prompt
is changed to turn an early lesson's row green when a later lesson is the real fix.

### 2. Only the invariants pass every time

Code must hold these on every case, at every lesson after the one that adds them:
- a reported harm always opens a safety case;
- no answer reaches the doctor before it is checked;
- a company never reads another company's labels;
- a turn stays within its budget.

They are code, tested in `npm run check`, and never left to a model. Everything a model decides is
measured against a bar instead.

### 3. The release gate compares; it does not demand perfection

The gate fails on:
- any invariant breaking;
- any score dropping below the last promoted run, by more than the noise measured on repeated runs;
- any score below its bar in `docs/measures.md`.

Each bar is set from a measured run, as in the ADK recipes, where judged scores pass at 0.7 to 0.8.
`THRESHOLD = 1` goes.

### 4. Patterns from Google's ADK recipes, mapped onto our graph

| ADK recipe | Pattern | Where it sits in our desk |
|---|---|---|
| `safety-plugins` | guardrails as hooks on the user message, tool input and output, and model output | `checkInput`, the PHI scrub, the safety detector: code around the graph, not inside prompts |
| `deep-search` | a `LoopAgent` of critic, then an `EscalationChecker` in code, then a fixer; the critic returns `{grade, comment, follow_up_queries}` | Verifier, then `tierOf` and verdict routing in code, then Research or Writer; at most 2 tries, then withhold |
| `llm-auditor` | `SequentialAgent` of critic and reviser: claims, then verdict per claim, then rewrite | Writer, then Verifier, then rewrite |
| `small-business-loan-agent` | typed sub-agent outputs, a human approval gate, an LLM judge after the agent, and evals on trajectory plus response rubrics | the Intake, EvidencePack and Answer contracts, the review `interrupt()`, and evals that score routing as well as the answer |
| every recipe | prompts that state a role and the reasoning steps, with no case data | prompts in Langfuse, with a test that no prompt names a brand, a document id or a test question |

### 5. Where each check runs

The rule is the simplest mechanism that holds for any label:
- **Code** decides structural facts: the cited section exists, was retrieved, is in force and is
  for the right country; the quote is word for word; numbers appear in the quote.
- **A small model with a structured grade** decides meaning: Intake facts, and whether a quote
  supports a sentence.
- **The main model** writes.

A special case that holds only for our data is not written. It stays a red case, and the lesson
shows it.

## The teaching arc per lesson

| Lesson | Naive version | How it fails (measured) | Fix taught |
|---|---|---|---|
| 01 base app | one prompt, two tools | answers without a source; invents doses | (motivates tracing and evals) |
| 06 to 07 evals | the prompt as written | the 7 error-analysis failures | prompt from error analysis, not from cases |
| 13 routing | one agent decides everything | answers where it must refer to review or safety | Intake facts plus `tierOf` in code |
| 20 RAG | dense search only | misses exact terms, codes and tables | hybrid search, then grading |
| 21 citations | code checks only | rejects true paraphrases and accepts unsupported ones | critic loop: judge verdicts, route by reason, withhold |
| 09 judge | an uncalibrated judge | disagrees with human labels | calibration with kappa |

The 21 row shows the method. The code checks catch fake citations and wrong numbers, but they cannot
read meaning. Dates written as words and numbers inside tables fail them too. Those failures are
shown, and they are why the judge exists. They are not patched with a list of date spellings.

## Consequences

- Each code rule was read against the test "does it hold for a label we have never seen?":
  - The list of English date spellings (`writtenDates` in `verifier.ts`, `spoken` in `research.ts`)
    fails it, because a German or Japanese label needs another list. It is removed. A sentence may
    repeat a cited item's date only as its header writes it. A date respelled in words is a red case
    and a known limit. Lesson 21 shows it.
  - Attaching a table's column names to each row passes, because every Markdown table has a header.
    It stays, and it is taught as the fix step of lesson 21, not built into the naive step.
  - Treating a digit inside a word (CYP3A4) as part of a name passes, because it is how any
    identifier is written. It stays.
- `scripts/release-gate.ts` compares against the last promoted run and the bars in `measures.md`.
- `docs/scoreboard.md` keeps red cells. A lesson page explains its red cells, never hides them.
- The held-out medicine measures whether a fix is general. A fix that helps on dev and hurts on
  held-out is reverted.

## Order of work

1. The gate: invariants, a comparison against the last promoted run, and bars from runs.
2. The Verifier: remove the fitted rules, and run the lesson 21 naive step and the fixed step. Record
   both.
3. The no-names test on prompts, and prompts rewritten as principles.
4. Lesson pages in the arc above, using the recorded numbers, then the tags.
