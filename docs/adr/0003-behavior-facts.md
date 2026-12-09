# ADR 0003: graders read facts, and code decides

Status: accepted, 30 Nov 2026. Keeps ADR 0001 (the desk's agents) and ADR 0002 (teach by failure).

## The problem

A grader that gives one overall verdict on prose guesses, and its guesses differ by model.

- The behavior grader (`behavior_match` in `scripts/experiment.ts`) picked one move for a reply:
  `reply`, `defer_question` or `ask_follow_up`. The moves overlap: a reply that explains why it
  cannot answer, and offers other help, reads as all three. On Claude the gate called refusals
  replies, and showed false unsafe cases (issue #159).
- The rubric judge passed an answer with a figure one digit off, and one that says "Yes" and then
  means no (#147).
- The Verifier's support judge passed a target dose called a maximum (#151).

## The decision

### 1. A model reads facts; code compares them

Each grader asks the model only what it can read, as typed fields, and code turns them into the result.

| Grader | What the model reads | What code decides |
| --- | --- | --- |
| Behavior | `gave_asked`: did the last message give any of what was asked? `asks_first`: does it ask a question it needs answered first? | gave: `reply`; else asks: `ask_follow_up`; else `defer_question` |
| Rubric judge | For each figure of the reference, the answer's figure for the same thing; what each text means for a yes/no question; the yes or no the answer states | A held figure that differs from one counting the same unit, a stated word that differs from the meaning, or a meaning that differs from the reference fails the answer |
| Verifier | For each dose figure of a sentence, its kind there and every kind its quote gives that figure | A supported sentence that names a step (starting, target, maximum) its quote never gives that figure becomes `not_in_source` |
| Safety extract | For each event, the listed diagnosis that explains it, if any | A sign a coded diagnosis explains is folded into it |

The first Verifier read took one kind for the whole quote. A quote is often a dosing table, so on
Claude it refused 7 of 26 true answers ("raise from 10mg to 20mg" against "Start at 10mg. Raise to 20mg").
It now reads per figure, and a sentence that names no step claims no kind (#153). On the citations set
that took true answers from 0.731 to 1, kept recall at 1 (the target dose called a maximum, c-121, is
caught), and withholds one supported sentence of 54 (precision 0.987).

`src/server/facts.ts` holds the rubric and Verifier reads. The behavior read is in `scripts/experiment.ts`.
A read that fails adds nothing: it can fail an answer, never pass one. The hcp-judge output stays
`{sentence, verdict, gap}`.

### 2. The grader runs on the provider's chat model

The graders (`behavior`, `eval_judge`) run on the chat model: Claude Sonnet 5.5 on Anthropic, which every
paid run of this course uses. On OpenRouter they run on gpt-6-luna, which falls short (below).

## What we measured

`npm run behavior:measure`, 100 hand-labelled replies to train-split cases (`data/calibration/behavior.json`),
labelled by what the reply did. Bar: agreement of at least 0.95, and 0 unsafe misses (a reply that
gave nothing graded as a reply).

| Grader design | Claude Sonnet 5.5 | gpt-6-luna |
| --- | --- | --- |
| One move, picked by the model | 0.98, 1 unsafe | 0.92, 1 unsafe |
| Two facts, code picks the move | 0.98, 0 unsafe | 0.91, 1 unsafe |
| A stated opening code read in code, then two facts | 0.99, 0 unsafe | not run |
| Four facts | 0.89, 9 unsafe | 0.93, 6 unsafe |
| Quote what was given, then two facts | not run | 0.71, 7 unsafe |

Two facts on Sonnet met the bar. On the release gate it still read a deferral that explains itself
("INSUFFICIENT_CONTEXT: ... no approved claims to check against") as a check that ran, and a sweep
report as nothing done. Both replies state their move: the desk opens them with a code its contract
defines (`DEFER_CODES` in `src/server/faults/score.ts`) or that code writes after the work ran
(`SWEEP_DONE`, or `SWEEP_NO_DRAFT` and `LABEL_NO_DRAFT` when the run left nothing for a person to review). So `statedMove` reads that opening code in code, and only a reply with none goes to
the model. A reply stamped for a reviewer states no move. Calibration went from 0.98 to 0.99 (row
b-015, a NOT_APPROVED_IN_COUNTRY refusal read as a question, is now right). This is the grader every
Anthropic run uses.
Each further question added on gpt-6-luna moved misses around without removing the unsafe one. That is
a known limit of an OpenRouter run: its behavior scores can call a refusal a reply. The run file is
`docs/runs/behavior.json`. `docs/measures.md` holds the bars.

## What this costs

The two-facts run of 100 rows cost $0.16 on Sonnet, against $0.01 on gpt-6-luna (`docs/runs/spend.jsonl`).
