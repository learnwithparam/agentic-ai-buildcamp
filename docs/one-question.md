# Follow one question through the desk

This page follows one real question from the chat box to the answer. Every payload below was
copied from one Langfuse trace, cut short where it runs long. Open any trace in your own Langfuse
and you see steps with these names. The model's words differ from run to run, so yours will not
match word for word.

The asker is a company B doctor in the US (`chidi.okafor`). The chat already holds one turn: a
question about the heart drug. The desk could not answer it, because the heart drug belongs to
company A. Then the doctor asks:

```text
What is the recommended NeuroVex dose for diabetic peripheral neuropathy?
```

## The steps in the trace

```mermaid
flowchart LR
  turn["hcp-medinfo-chat-turn"] --> router["router: intake, safety-detect"]
  router --> research["research"]
  research --> tools["tools: search_labels"]
  tools --> research
  research --> writer["writer"]
  writer --> verify["verify: dose-kinds, support-judge"]
  verify --> reply["reply to the doctor"]
```

| Span | What it does |
| --- | --- |
| `hcp-medinfo-chat-turn` | The whole turn, from the message in to the reply out |
| `router` | Reads the new message and sorts it into one tier |
| `intake` and `safety-detect` | Two model calls inside the router: the facts, and any patient harm |
| `research` | The Research agent. It picks lookups and never answers the doctor |
| `tools` and `search_labels` | Searches the labels the asker may read |
| `search-rewrite`, `embed`, `search-grade` | The steps inside one search |
| `writer` | The Writer agent. It answers from the evidence and nothing else |
| `verify` | Checks every sentence before the doctor sees it |

## 1. The router reads only the new message

The router gets the earlier turn as context and the new message on its own. A question the desk
could not answer does not make the next one wrong.

```text
Earlier turns, for context only:
Doctor: What is the CardioNex dose for a patient with eGFR 24 mL/min who is not on dialysis?
(the desk replied INSUFFICIENT_CONTEXT)

Message to read:
Doctor: What is the recommended NeuroVex dose for diabetic peripheral neuropathy?
```

The `intake` call records facts. It never decides what the desk does:

```json
{"medicine": "NeuroVex", "asks_for": "how_to_give", "use_outside_label": false, "harm_reported": false, "wants_written_draft": false}
```

The `safety-detect` call asks one thing: did something happen to a patient?

```json
{"happened": false, "harm": false, "reason": "The message only asks for the recommended dose of NeuroVex for a labeled-type use and describes no patient event."}
```

Code then picks the tier from those facts:

```json
{"tier": "answer", "reason": "a question the label answers", "asksForAdvice": false}
```

`answer` sends the message on to research. `stop`, `safety` and `review` each take another path,
which lesson 13 builds.

## 2. The Research agent chooses a search

Research is given the question, the facts and a list of lookup tools. Its first model call writes
no text. It asks for one tool:

```json
{"name": "search_labels", "args": {"query": "NeuroVex recommended dose for diabetic peripheral neuropathy"}}
```

## 3. Search reads only what the doctor may read

The server adds who is asking before the search runs. The model cannot change these fields.

```json
{"query": "NeuroVex recommended dose for diabetic peripheral neuropathy", "asker": {"tenantId": "pharma_b", "country": "US"}, "today": "2026-11-23"}
```

Inside the search, `search-rewrite` makes the question stand on its own. `embed` turns it into a
vector for pgvector. `search-grade` reads the passages found and grades each from 0 to 3.

The best ones come back, all company B sections in force in the US:

| Section | Title | Grade |
| --- | --- | --- |
| `neurovex-uspi-v1 2.1` | Recommended Dosage | 3 |
| `neurovex-uspi-v1 2.2` | Dose Increase and Maximum Dose | 3 |
| `neurovex-uspi-v1 14.2` | Dose-Ranging Study | 2 |
| `neurovex-uspi-v1 2.6` | Dose Adjustment for Tolerability | 2 |
| `neurovex-uspi-v1 14.1` | Painful Diabetic Peripheral Neuropathy: NEURO-BRIDGE | 1 |

Each result carries its text, its status and its date. So the next agent can see why it may use it.

Research then makes a second model call. It calls `finish_research` with nothing missing:

```json
{"missing": []}
```

## 4. The Writer answers one sentence at a time

The Writer gets the five sections as numbered evidence. It returns a list of sentences, not a block
of text. Each sentence names the section and the exact words it rests on:

```json
{"text": "The maximum daily dose is 100mg.", "kind": "fact", "caution": true,
 "evidence": [{"doc_id": "neurovex-uspi-v1", "section": "2.2", "quote": "- The maximum daily dose is **100mg**."}]}
```

The model points at the evidence by number. Code copies the quote from the section, so the model
cannot make a quote up.

## 5. The Verifier checks before the doctor sees anything

`verify` runs checks in code first. Then two model calls take what code cannot judge.

`dose-kinds` reads each dose figure in a sentence and in its quote. Is 100mg a starting dose, a
usual dose or a maximum? A sentence must not call a figure something its quote does not.

`support-judge` asks whether each quote really states what its sentence says:

```json
{"verdicts": [{"sentence": 0, "verdict": "supported", "gap": ""}, {"sentence": 1, "verdict": "supported", "gap": ""}]}
```

All five sentences passed, so the step ends with `"next": "shown"`. The reply is built from the
sentences, and each gets its citation:

```text
The recommended starting and maintenance dose of NeuroVex for diabetic peripheral neuropathy is
50mg orally twice daily, with or without food [neurovex-uspi-v1, 2.1]. The dose is not titrated
[neurovex-uspi-v1, 2.2]. The maximum daily dose is 100mg [neurovex-uspi-v1, 2.2]. Higher doses
gave no more pain relief in the trial and caused more dizziness [neurovex-uspi-v1, 2.2]. Because
the dose is not titrated, do not add a higher dose in patients who report little pain relief in
the first weeks [neurovex-uspi-v1, 2.6].
```

A sentence that fails sends the work back to Research or to the Writer, within a limit. After that
the desk shows part of the answer or holds it back. This same question was held back once in
seven tries during testing. A held back answer is the safe outcome, not a crash.

## Try it yourself

1. Sign in to the app as `chidi.okafor@pharma-b.example.com` and ask the heart drug question.
2. Watch the search find no company A section.
3. Ask the pain medicine question in the same chat.
4. Open Langfuse, go to Tracing, and open the newest `hcp-medinfo-chat-turn`.
5. Click each span in the tree. Compare its input and output with the steps above.

`npm run demo:check` plays the demo chats on the real model. It fails on any wrong answer.

## The same path as a drawing

`npm run flows:capture` asks three questions through the running app. Two come from a company A
doctor: the eGFR 24 dose and the child dose. The third is the eGFR 24 dose from a company B doctor.

The script reads each turn's trace back from Langfuse. It writes one file per question to
`docs/flows/main`, with the hops in order. Each hop names the part that made the call and the part
it called. It keeps short cuts of what went in and what came out.

The buildcamp drawings in lwp-canvas are made from these files. So the drawing shows the same spans
you just clicked through.
