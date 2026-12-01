# ADR 0001: the desk is a supervisor with specialist agents

Status: accepted, 27 Nov 2026.

## Context

Today one agent loop in `src/server/graph.ts` does every job. It routes the message, searches the labels, writes the answer and repairs it. When an answer failed a check, the fix went into that loop as a regex, a prompt rule fitted to one eval case, or a second model that guessed what the first one meant. These are the flaws, each a place in today's code:

1. The doctor sees the answer before it is checked, because `agentStep` streams it through `config.writer`.
2. After the answer is written, a second model guesses which claims it makes (`CLAIMS_PROMPT` in `citations.claims.ts`).
3. A failed answer gets one blind rewrite with the tools turned off (`citeStep`, `rewriteFeedback`).
4. Research is capped by counting rounds (`evidenceRounds`, `MAX_TOOL_ROUNDS`), and the prompt forbids a second search.
5. Outcomes and citations are words in free text, repaired by regex (`stampFollowUp`, `REVIEW_STAMP`, `parseCitations`).
6. Routing is prose in a prompt, with English word lists patched underneath (`DRAFT_REQUEST`, `DOSE_WORDS`).
7. The desk prompt gained one rule for each failed eval case.
8. Label identity comes from how ids are spelled (`familyOf` and `-v\d+`), and the PHI rule names our medicines.
9. Version facts have a code path of their own (`versionRecord`, `checkVersionDate`).
10. Every step runs on the main model, and the judge is called once per claim.

## Decision

The desk is a LangGraph graph. A supervisor written in code holds the turn and decides who runs next. Each specialist has one job, a typed input and output (zod, in `src/server/agents.ts`), a model of its own and a measure of its own. Agents share only their final result through graph state, never their scratchpads, as the LangGraph multi-agent guide describes.

```mermaid
flowchart LR
  Q[Doctor's message] --> I[Intake]
  Q --> S[Safety]
  I --> SUP{Supervisor: tierOf}
  S --> SUP
  SUP -->|safety| SR[Safety report + E2B draft]
  SUP -->|stop| ST[Fixed reply]
  SUP -->|answer or review| R[Research]
  R --> W[Writer]
  W --> V[Verifier]
  V -->|pass, answer| OUT[Answer shown]
  V -->|pass, review| H[Human reviewer: interrupt]
  V -->|evidence gap| R
  V -->|writing fault| W
  V -->|2 tries used| WH[Withheld reply]
```

| Agent | Its one job | Model | Input | Output | Its measure |
|---|---|---|---|---|---|
| Intake | Read the message and state facts about it | cheap (`STAGE_MODEL`), one structured call | the message, the doctor's country | `IntakeFacts` | routing accuracy on the routing gold rows |
| Safety | Decide whether harm or a special situation was reported, independently of Intake | cheap, reuses `detectEvent`, then `safety/extract`, `meddra`, `e2b`, `clock` | the message | `Detection`, then a case draft | AE recall and precision |
| Research | Find the label text the question needs | stage model picks the tools (amended 28 Nov 2026, below); the tools are code | the question, `IntakeFacts`, and a query from the Verifier on a retry | `EvidencePack` | recall@5 and MRR on the 150-query set |
| Writer | Write the answer from the evidence only | main model, no tools | the question, the `EvidencePack`, sentence problems on a retry | `Answer` | true-answer pass rate |
| Verifier | Check every sentence against the evidence | code checks, then one batched judge call on the cheap model | the `Answer`, the `EvidencePack`, today, the country | `Verdict` | precision and recall on the 120-row gold set |
| Human reviewer | Approve or edit a written draft | none: a LangGraph `interrupt`, resumed with `Command` | the passed `Answer` | the approved reply | unchanged |

### The contracts

- `IntakeFacts`: `harm_reported`, `special_situation`, `wants_written_draft`, `medicine` (one of the tenant's medicines, `other` or `none`), `asks_for` (how_to_give, coverage, information or other), `use_outside_label`, `asks_for_advice`, `country`. Each is a fact about the message, never a route. The list of medicines comes from tenant data, so the schema is built per tenant.
- `EvidencePack`: a list of `{ doc_id, section, text, status, country, effective_date, source_tool }`. Every tool result, `label_versions` and `approval_status` included, lands here in the same shape. A version date is evidence like any other quote, so it needs no code path of its own.
- `Answer`: `{ outcome, sentences, question? }`. `outcome` is one of `answered`, `not_in_label`, `follow_up`, `draft_for_review`. Each sentence is `{ text, kind: "fact" | "not_in_label", evidence: [{ doc_id, section, quote }] }`. The Writer returns this through a tool schema, so there is no free text to parse.
- `Verdict`: one `{ sentence, ok, reason }` per sentence. `reason` is an evidence gap or a writing fault (`EVIDENCE_GAPS`, `WRITING_FAULTS`), and that split is the routing rule below.

Amended 1 Dec 2026, after a release-gate run. The judge refused the sentence that answered the question (it answered "contradicted" with a gap that ended "the statement is supported"), and the rest of the reply was shown without it. The Writer now marks the sentences that answer (`answers`), and part of a reply is never shown when a refused sentence is one of them or is a `not_in_label` sentence (`canShowPart`). A wrong judge reading now costs a withheld reply. Asking the judge for `gap` before `verdict` was measured on the 120-row gold set and not kept: precision went from 1 to 0.987.

### The supervisor's rules, all code

- `tierOf(intake, detection)` picks the path in a fixed order: safety, then stop, then review, then answer. A unit test covers each branch. A dose question with `medicine: none` returns the fixed follow-up question without calling Research.
- On a failed `Verdict`, the reason decides who runs next:
  - An evidence gap (a judge verdict of `not_in_source`) goes back to Research, with that sentence as its query. The Writer names evidence by item and sentence number and code copies the quote (amended in S6), so `unknown_section`, `not_retrieved` and `quote_not_in_section` are Writer faults: they point at evidence the pack does not have at that number.
  - A writing fault (`number_not_in_quote`, `not_in_force`, `wrong_country`, or a judge verdict of `contradicted`) goes back to the Writer, with the sentence and its reason.
  - After 2 tries the reply is withheld, with `WITHHELD_REPLY`, and the turn is logged for review.
- Every turn has a budget: a cap on steps (`recursionLimit`), and on model calls and dollars (`withinBudget` in `src/server/ops/meter.ts`, which reads the meter the gateway's fetch fills). A turn past its cap stops and withholds.

### What the doctor sees

The run shows as assistant-ui tool parts: intake, research, writing, checking. The answer text is sent only after the Verifier passes it. Nothing unchecked reaches the screen.

### The Verifier

1. Code checks, in order. The cited section exists and is in the `EvidencePack`. Its document is in force today and is for the doctor's country. For a `fact`, the quote is verbatim in the section and every number in the sentence is in the quote, or the doctor gave it. These reuse `quoteIsVerbatim`, the number check and the in-force and country checks from `citations.claims.ts`.
2. One judge call on the cheap model reads every sentence that passed the code checks, with its quotes. A `not_in_label` sentence is judged against the whole `EvidencePack`, which the judge always reads in full. The judge returns `supported`, `not_in_source` or `contradicted` for each sentence. The prompt is fixed and the variable text goes last, so the provider's prompt cache applies. `judgeMessage` and `readVerdict` (src/server/verifier.ts) build the call and read its reply.

### Labels by metadata

The label family is the SPL `setId`, and sections come from SPL section codes. The PHI rule names no medicine. Then a new medicine is new data, not new code.

## Built on LangGraph, not beside it

| Need | LangGraph piece used | Ours |
|---|---|---|
| Supervisor routing | `addConditionalEdges` with `tierOf` and the verdict reason as the edge functions | the two edge functions |
| Intake and Safety at once | two edges out of `START` (fan out), joined before the supervisor edge | nothing |
| Step cap per turn | `recursionLimit` in the run config | nothing |
| Retry on a provider error | `retryPolicy` on each node that calls a model | nothing |
| Human review | `interrupt`, resumed with `Command({ resume })`, on the Postgres checkpointer | nothing |
| Live run panel | `streamMode: "custom"` through `config.writer`, shown by `useLangGraphRuntime` | the event shapes |
| Typed handoffs | state channels in `Annotation.Root` | the zod schemas |

These parts have no LangGraph equivalent, so they are ours:

- **The dollar budget.** LangGraph counts steps, not money. The ledger reads `usage.cost` from OpenRouter in `gateway.ts`.
- **The Verifier's checks.** They are domain rules about label text.
- **Every model call.** It stays on the `openai` client through `gateway.ts`, so there is one place for keys, tracing and cost. `@langchain/langgraph-supervisor` and `createReactAgent` would need a LangChain chat model and a second way to call the model, so they are not added.

## What is deleted

- `CLAIMS_PROMPT` and the claim extractor, because the Writer states its own sentences and evidence.
- `citeStep`'s rewrite, `rewriteFeedback`, `stampFollowUp`, `REVIEW_STAMP`, and `parseCitations` as the check.
- `evidenceRounds`, `MAX_TOOL_ROUNDS`, `DRAFT_REQUEST` and `DOSE_WORDS`.
- `versionRecord`, `checkVersionDate` and the claim-kind work not yet committed in this worktree.
- Every desk-prompt line that quotes or paraphrases an eval question.

## Cost

- The cheap model runs Intake, Safety, the judge and Research. The main model runs only the Writer.
- There is one judge call per answer, not one per claim.
- The per-turn meter already exists: `src/server/ops/meter.ts` reads `usage.cost` from every call the gateway makes, and `npm run ops:measure` reports cost, calls and stage timings per turn. The turn budget reads that meter. Each measure script appends its total to `docs/runs/spend.jsonl` and stops before it would pass its declared budget.
- The OpenRouter key already has a monthly limit, and the gateway answers 429 once a key's daily budget is spent (`isBudgetSpent`).
- Work on one agent reruns that agent's gold set, then only its failed rows. The 22-case release gate runs once per finished step.
- The target in `docs/measures.md` is dollars per turn below the baseline measured in step S2.

## How this stops the old mistakes

- No prompt line may quote a test question, and no regex may stand in for a model's judgement. A structural test in `npm run check` fails when a medicine name, a brand id or an eval case id appears in `src/server`.
- A third medicine is added only after the build. Its 10 cases must pass with no code diff.
- When a measure fails twice from the same cause, the design changes, and the user is told why. There is no third patch.

## Alternatives considered

- **Keep the one agent loop and fix its checks.** That is the last four days, and flaws 1 to 10 come from it.
- **A model as the supervisor** (`createSupervisor` from `@langchain/langgraph-supervisor`, or handoff tools with `Command.PARENT`). It is rejected because the routes are a fixed set chosen from facts. "Building effective agents" says routing suits cases where the categories are distinct and the classification is reliable. A model choosing the route would cost a call per turn and could not be unit tested. Code makes the choice, and the model only states the facts.
- **A swarm, where agents hand off to each other.** It is rejected because it has no single place to hold the budget or the retry count.
- **Orchestrator-workers.** It is not needed, because the subtasks are known in advance and do not have to be planned per question.

Only Research is an agent in the article's sense: it chooses its own tool calls. The rest is a workflow on fixed code paths. Writer and Verifier form the evaluator-optimizer loop, and Intake with Safety is parallel sectioning, with a guardrail running beside the main task. The article's advice is to use the simplest design that passes the measures.

## Sources

- LangGraph.js multi-agent concepts and the supervisor guide, `docs/concepts/multi_agent.md` and `docs/agents/multi-agent.md` in `langchain-ai/langgraphjs`, read through Context7 on 27 Nov 2026. They cover shared state against a private scratchpad, handoffs with `Command`, and the supervisor and swarm designs.
- Anthropic, "Building effective agents", 19 Dec 2024. It covers workflows against agents, the routing, parallelization and evaluator-optimizer patterns, stopping conditions, and human checkpoints.

## Amendment, 28 Nov 2026: Research moves to the stage model

Measured on the release gate on Claude: a Research step on the chat model (Sonnet 5.5) cost $0.0058.
Three steps and the Writer passed the $0.02 turn cap, so 4 of 22 answers were withheld. The chat model
also turns the forced tool choice into auto. Research picks tools and never writes for the doctor, so
it runs on the stage model. On OpenRouter both tiers are one model, so nothing changes there. The
Writer stays on the chat model.

## Amendment, 30 Nov 2026: the turn cap fits the supervisor's own loop

Measured on Claude: one round (Research on Haiku 5.5, the Writer on Sonnet 5.5, the Verifier) cost
$0.0207, and the Writer was $0.0154 of it. The $0.02 cap was spent after one round, so every answer
the Verifier sent back once was withheld as "more lookups than one answer may use" (issue #153). The
Writer stays on the chat model, since it writes for the doctor. The cap is now $0.05: the
supervisor's two rounds on Claude, $0.0414, plus room for one more Research step. A test holds the
cap at or above two measured rounds. On a cheaper provider the 20-call cap still stops a loop first.

## Amendment, 30 Nov 2026: only a request to give the medicine is stopped

On Claude, Intake stopped a step-therapy question as off-label: the patient had just been in hospital
for acute heart failure, which the label rules out as a use. A free-text field naming "the use asked"
took that history as the use on 3 of 3 reads. Intake now states what the message asks for, as a
choice (`asks_for`), and code stops only `how_to_give` outside the label. A question about the label
or a payer rule is answered, and the Verifier checks each sentence. `npm run intake:measure` now holds
every case the desk answers, on any slice: 0.97 before, 1.0 after, on 33 cases on Claude.
