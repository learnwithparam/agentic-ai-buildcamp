---
title: "Workshop: Replay the Chats That Broke, Then Run Every Case"
description: "Replay the chats that failed in a live demo on the real model, fix each cause, show the doctor how each answer was made, then run every case at once and read what still fails."
---

# Replay the chats that broke, then run every case

## 1. Hook & Goal

**The problem:** Every lesson passed its own cases. Then the desk was shown live, and real doctors typed real follow-ups. It broke in ways no single case had tried.

- **A good follow-up was refused.** A doctor asked about a 9-year-old, and the desk rightly refused. Then the doctor asked "US patient with eGFR 32?". That was refused too, "because it asks about a child".
- **Every dose question got the same four sections.** Five questions got the same results. Each search had the same words added.
- **A question about Germany got the US label.** The search never looked at the country in the question.
- **Nobody could see why.** The answer showed its citations. It did not show what was found, how well it matched, or if the check passed.

A lesson case tests one thing. A demo tests the whole desk at once, in the order real people ask.

**Your goal:** Build these parts.

- **A repro set.** A script plays the chats that broke. It signs in as the demo users and calls the real model. Each turn says what a right answer is. It fails on any miss.
- **Four fixes,** one per cause. The router sorts only the latest message. One desk prompt is filled in per company. Search takes the country the question is about. Each result keeps its score.
- **A run record under each answer.** The doctor opens "How this answer was made". It shows how the question was sorted, what was looked up and what the check found.
- **A desk rebuilt for real use.** It gets named agents and a better search. It gets safety, gate and audit parts too.
- **One full run** of all 83<!-- from: docs/runs/scoreboard-23.json#total --> cases on the finished desk, with every miss read and filed.

## 2. Picture & Mental Model

<!-- canvas -->
![Replay the chats that broke before each release.](../images/canvas/replay-the-chats-that-broke-before-each-release.svg)

> **Shows:** the drawing "Replay the chats that broke before each release". Chats that broke are replayed before each release.

Step through [Replay the chats that broke before each release](https://canvas.learnwithparam.com/case.html#hcp/30) one part at a time.
<!-- /canvas -->

A failure seen live becomes a script first. The script turns red on the old code. Each fix turns one part of it green. The full run then checks that no fix broke a case from an earlier lesson.

**Cases:** what breaks and how the system holds.

| Case | What breaks | How the system holds |
| --- | --- | --- |
| A follow-up after a refusal | The doctor is refused twice for one bad message | The router sorts only the latest message |
| A question about another country | The doctor gets the wrong country's dose | Search ranks that country's label and marks it as such |
| The same four sections every time | Answers stop fitting the question | The model writes the search words, and nothing is added |
| An answer nobody can explain | A doctor cannot judge it, a teacher cannot debug it | Each answer keeps a run record the chat shows |

### The flow

This follows the follow-up that was refused in the demo, after the fix.

```mermaid
sequenceDiagram
    participant D as Doctor
    participant I as Intake
    participant R as Research
    participant W as Writer
    participant V as Verifier
    participant P as Run record
    D->>I: US patient with eGFR 32?
    Note over I: Earlier turns are context only
    I->>R: Facts: heart medicine, a dose, country US
    R->>W: Evidence pack, the sections found
    W->>V: Sentences, each with its quote
    alt Every sentence holds
        V-->>D: Answer sent
    else Still failing after two tries
        V-->>D: The part that holds, or please ask a person
    end
    V->>P: Facts, lookups, scores, check
    P-->>D: How this answer was made
```

The record is built from the same steps the trace holds. So the screen and the trace tell one story.

### Where it sits

The doctor, the app and the API stay where they were. Inside the API, one agent loop becomes a supervisor with named agents. A rate limit sits in front of the chat, and the label reader runs inside the app.

```mermaid
flowchart LR
    U[Doctor in the app] --> API[API]
    API --> LM[Chat rate limit]
    LM --> IN[Intake]
    IN -->|code picks the path| RS[Research]
    RS -->|query and country| VS[(Label index)]
    RS -->|evidence pack| WR[Writer]
    WR --> VF[Verifier]
    VF -->|evidence missing| RS
    VF -->|writing fault| WR
    VF --> RR[(Run record in the thread)]
    RR -->|How this answer was made| U
    PDF[Tagged label PDFs] -->|read in process| VS
    DT[Repro set] -->|real sign-in, real model| API
    classDef new fill:#fde68a,stroke:#b45309,color:#1c1917
    class LM,IN,RS,WR,VF,RR,DT new
```

Every agent calls its model through one gateway file, which keeps the budget.

### Concepts

- [Repro set](../walkthrough.md#c-repro-set)
- [Run record](../walkthrough.md#c-run-record)
- [Hybrid search](../walkthrough.md#c-hybrid-search)
- [Rerank](../walkthrough.md#c-rerank)
- [BM25](../walkthrough.md#c-bm25)

## 3. Hands-On Steps

```bash
git checkout checkpoint/23-full-run
npm install
```

This tag is where lesson 23 starts. It holds what the earlier lessons built and none of this lesson's own files.

You change these files. The first four lines fix the demo, and the rest rebuild the desk:

- `scripts/demo-turns.ts`: the repro set, run as `npm run demo:check`.
- `src/server/tiers.ts`: `routerInput`, what Intake reads.
- `src/server/desk-prompt.ts`: `deskFacts` and `fillDeskPrompt`, one prompt per company.
- `src/shared/run.ts` and `src/client/chat/RunSteps.tsx`: the run record and its panel.
- `src/server/agents.ts`, `src/server/supervisor.ts`, `src/server/research.ts`, `src/server/writer.ts` and `src/server/verifier.ts`: the agents, their typed results and the supervisor's rules.
- `src/server/gateway.ts`: one door for every model call, on OpenRouter or Anthropic. It keeps the budget and the spend ledger.
- `src/server/rag/chunk.ts`, `src/server/rag/grade.ts`, `src/server/rag/rewrite.ts`, `src/server/rag/search.ts` and `src/server/migrations/011_label_search.sql`: passages, the search by words, the grader and the follow-up rewrite. Search also takes the question's country and shows each score.
- `scripts/search-eval.ts`, `scripts/citations-eval.ts` and `scripts/faults-eval.ts`: `npm run search:measure`, `npm run citations:measure` and `npm run faults:measure`.
- `src/server/faults/`: the broken tools the fault run hands the agent.
- `src/server/safety/detect.ts` and `src/server/safety/clock.ts`: the second safety check and the 24 hour clock.
- `src/server/phi.ts` and `src/server/phi.model.ts`: placeholders for each patient, and a model pass for what the rules miss.
- `src/server/safety/draft.ts`, `src/server/safety/extract.ts`, `src/server/safety/meddra.ts`, `src/server/safety/e2b.ts` and `src/server/safety/reference.ts`: the case draft the safety reviewer reads.
- `src/server/rag/extract.ts`: the label reader, now inside the app.
- `src/server/ops/limits.ts`, `src/server/ops/review-events.ts`, `src/server/ops/metrics.ts` and `src/server/ops/today.ts`: the rate limit, the audit trail, the numbers per turn and the date.
- `src/server/facts.ts` and `src/server/prompt-store.ts`: facts a model reads and code compares, and one named prompt per agent.
- `src/server/migrations/010_review_run.sql`, `012_safety_escalation.sql`, `013_chat_limits.sql`, `013_review_events.sql` and `014_dose_terms.sql`: the tables behind these.
- `scripts/eval-release.ts` and `data/evals/floor.json`: one release case per slice, and the floor the gate holds.

You also remove old files:

- The old model stream, `src/server/stream-model.ts`.
- Lesson 21's replay: `scripts/citations-replay.ts`, `scripts/citations-replay.test.ts` and `data/evidence/citations-replay.json`.
- The saved PDF reader output in `src/server/rag/fixtures/`: `cardionex-uspi-v2.docling.json`, `cardionex-clarion-hf-trial.docling.json` and `cardionex-clarion-hf-trial.docling.md`.

`git diff --stat checkpoint/23-full-run main` lists every file.

Once the files are in place, start the parts this lesson needs:

```bash
npm run dev
```

### Step 1: Replay the chats that broke

Turn each failure into a chat the script can play. The script signs in as the demo users and asks through the real API:

```bash
npm run demo:check
```

On the lesson 22 checkpoint most turns were wrong.

Every dose search had the same words added. The Germany draft used the US label. Japan got no answer. A company B doctor who asked about the heart drug got no answer. The answer should say which drug company B does sell.

**Expect:** Turn each failure into a chat the script can play.

**Fix if stuck:** You may see this: `demo:check` fails at sign-in. Run `npm run setup`.

### Step 2: Sort only the latest message

The router used to read the last six messages as one block. One refused message made every later message look refused. Now it reads the latest message alone. Earlier turns come as context, and the desk's own replies come only as their kind:

```ts
const earlier = said
  .slice(0, lastAt)
  .slice(-6)
  .map((line) => (line.doctor ? `Doctor: ${line.text}` : `(${deskKind(line.text)})`));
const latest = `Message to read:\nDoctor: ${said[lastAt]!.text}`;
```

A refusal's wording never reaches the router, so it cannot copy the reason. Step 6 renames the router to Intake, and it reads the same input. Both demo follow-ups now get a dose.

**Expect:** Both demo follow-ups now get a dose.

**Fix if stuck:** Check the table at the end of this page.

### Step 3: Fill one desk prompt per company

The prompt in the code said "Pharma A, CardioNex" for everyone. Company B's doctors got a heart drug citation as their example. Now the prompt is a template. `deskFacts` fills it from the signed-in user:

```ts
return {
  company: tenant?.name ?? user.tenantId,
  medicines: medicines.join(", "),
  country: user.country,
  today,
  approval: ...,
  example: exampleCitation(user.tenantId, medicines, user.country, today)
};
```

The example is the dose section of that company's own label in force. A test fails when a company B prompt names the heart drug.

**Expect:** A test fails when a company B prompt names the heart drug.

**Fix if stuck:** Check the table at the end of this page.

### Step 4: Search the country the question names

The model now writes the search words itself, and passes a country when the question names one. Each result keeps its score, so you can see why it won. The Germany draft now quotes the German label, `cardionex-de-smpc 2.2`. The Japan question cites `cardionex-jp-label`.

```bash
npm run demo:check
```

Every turn is right now.

**Expect:** The Germany draft now quotes the German label, `cardionex-de-smpc 2.2`.

**Fix if stuck:** Check the table at the end of this page.

### Step 5: Show how each answer was made

The graph keeps one run record per reply. It holds the tier and its reason. It holds each lookup with what it asked and found. It holds the citation check. The chat shows it under the answer, closed until the doctor opens it.

Sign in as company A's US doctor (`ana.rivera`) and ask "Can a patient on spironolactone take CardioNex?". Open "How this answer was made":

![The chat answer with the box "How this answer was made" open under it.](../images/full-run/01-run-panel.png)

> **Shows:** the answer to the doctor's question. Under it the box "How this answer was made" is open. It says how the question was sorted. It also lists the label sections that were looked up.

The search found a few sections. The best was `cardionex-uspi-v2 7.1`, in force in the US. The check passed.

**Expect:** The best was `cardionex-uspi-v2 7.1`, in force in the US.

**Fix if stuck:** You may see this: No "How this answer was made". Restart `npm run dev`, then ask again.

### Step 6: Split the desk into agents

The desk from lesson 22 is one agent loop. It sorts the question, searches, writes and fixes its own answer. When an answer is wrong, you cannot tell which of those jobs failed.

Now a supervisor runs named agents. Each has one job and a typed result, in `src/server/agents.ts`:

- **Intake** reads the latest message and returns facts: a reported harm, the medicine, the country. `tierOf` in code picks the path from those facts.
- **Research** calls the label tools and returns an evidence pack. It holds each section found, with its document, status and dates. It never answers the doctor.
- **The Writer** gets only the evidence pack. Each sentence it writes names the section and the exact quote it rests on.
- **The Verifier** checks each sentence against its quote. Code checks first, then one judge call covers all of them.

Measure Intake on its own with `npm run intake:measure`. It reads the routing cases and every case the desk should answer. It picks the right path at a rate of 1<!-- from: docs/runs/intake.json#measures.intake.tier_accuracy -->, read from `docs/runs/intake.json`. A routing miss now shows up in Intake's own run, not as a bad answer three steps later.

That run caught one miss on Claude. A doctor asked about step therapy for a patient just out of hospital with acute heart failure. The label says the medicine is not for acute heart failure, so Intake called the question off-label. But the doctor asked about coverage, not about giving the medicine.

Research has its own run too, `npm run research:measure`. On 99 in 100 questions its pack holds a section that answers. The number is 0.987<!-- from: docs/runs/research.json#measures.research.pack_hit -->.

Intake now records what the message asks for: how to give it, coverage, label information or other. Code stops only a request to give the medicine outside the label.

The supervisor in `src/server/supervisor.ts` reads the Verifier's reason. A fact that was never found goes back to Research. A wrong number goes back to the Writer. The doctor sees no answer text until the Verifier passes it.

`MAX_TRIES` is 2. When the second answer still fails, the supervisor asks if part of it is safe to show:

- A part is shown only when at least one fact passed.
- Nothing is shown when a refused sentence was a warning, a limit or a dose rule.
- Nothing is shown when the refused sentence was the answer itself.
- A shown part ends with a line that says something was left out.

Otherwise the doctor gets the held reply. A draft for a medical reviewer is never cut down. A person reads it instead.

Every model call goes through `src/server/gateway.ts`. `MODEL_PROVIDER` picks OpenRouter or Anthropic, and the gateway keeps the budget and writes each call's cost to `docs/runs/spend.jsonl`.

To run every agent on Claude, the key goes into Langfuse, never into `.env`:

1. In Langfuse, under **AI Gateway**, **Connections & Models**, add an Anthropic connection and paste your Anthropic key.
2. Keep the OpenRouter connection. Anthropic has no embeddings, so the label search still embeds on OpenRouter.
3. Under **Gateway keys**, allow `anthropic:claude-sonnet-5-5` and `anthropic:claude-haiku-5-5` on both keys, next to the embedding model.
4. Set `MODEL_PROVIDER=anthropic` in `.env`, then run `npm run doctor`. It makes one call through the gateway. If the gateway refuses the key, it names the models the key must allow.

On Anthropic the behavior grader asks Claude through the gateway, so `OPENAI_API_KEY` is not needed.

**Expect:** It picks the right path at a rate of 1, read from `docs/runs/intake.json`.

**Fix if stuck:** Check the table at the end of this page.

### Step 7: Search two ways, inside the permissions

`hybridSearch` first keeps only the documents in force on the day, among those OpenFGA lets this doctor read. An old label version is never a candidate, so it can never be cited. The `label_versions` tool answers questions about history.

Then it runs two searches at once, which is called hybrid search. The first is a vector search: pgvector finds the nearest passages.

```sql
SET LOCAL hnsw.iterative_scan = strict_order;
SELECT ..., 1 - (embedding <=> $1::vector) AS score
FROM label_chunks
WHERE embedding_model = $4 AND doc_id = ANY($2)
ORDER BY embedding <=> $1::vector
LIMIT $3;
```

Three things to notice:

- **`doc_id = ANY($2)` is lesson 11's OpenFGA list.** The filter is in the query, not applied afterwards. So a pharma_b section is never a candidate for a pharma_a doctor.
- **`iterative_scan = strict_order` keeps the index scanning.** It goes on until enough rows pass the filter, still nearest first. Without it, a selective filter can leave too few rows.
- **`embedding_model = $4` compares like with like.** Change the model, and the old rows are invisible until you ingest again.

The second is BM25, written in SQL in `LabelChunkStore.keyword`. It scores a passage by how often it holds the question's words. A rare word such as "CYP3A4" counts for more than "patient". A long passage does not win by length.

A vector blurs "36 hours" into "a while". BM25 finds those exact words.

Each search hands back 50 passages. Reciprocal rank fusion merges the two lists. In each list, a passage scores 1 / (60 + its rank). Its two scores add up, so a passage high in either list rises.

Then each section keeps its best passage.

Merging the two lists can drop the best section. Take "Can a mother who is nursing her baby take CardioNex?". Keyword search (BM25) matches nearly every passage on the word "take". So passages both searches found rank above 8.2 Lactation, which only meaning search found. So the 30 sections that go on are the top 15 of each search, in fused order.

**Expect:** your result matches the example in this step.

**Fix if stuck:** Check the table at the end of this page.

### Step 8: Let the model say which sections answer

Fusion finds what is near the question. It cannot tell a section that answers from one that only shares its words. A fixed similarity floor cannot either.

Take "Can my patient drink alcohol while taking CardioNex?". It scores high on the boxed warning. That section is about the heart drug, but says nothing about alcohol.

So the search reranks them. `gradePassages` sends the question and all 30 sections to the chat model, in one gateway call.

Each passage is headed with its document, medicine and country. So a heart drug section cannot pass for an answer about the nerve drug. Each section gets a grade:

```text
3 states, in its own text, what the question asks for: the number, the yes or no, or the instruction.
2 states part of it, or the rule the answer depends on (a table, a limit, a "do not use").
1 is about the same subject, or gives background, but a doctor could not answer from it.
0 is about something else.
```

Nearly every relevant section gets a 3. So a grade cannot say which to read first. In the same call, the model also lists the sections it graded 2 or 3. The most direct comes first. That list sets the order, as in RankGPT.

If no section grades 2 or more, search returns nothing, and the agent says INSUFFICIENT_CONTEXT. Otherwise the sections come back in the model's order, then the ones that only help. Each result carries its scores: the fused score, its rank in each search, and its grade. The trace shows why a section was picked.

A result is the whole section, not the passage. So the agent reads, and cites, what the label prints.

**Expect:** The trace shows why a section was picked.

**Fix if stuck:** Check the table at the end of this page.

### Step 9: Write a follow-up out in full

A doctor asks "Can I start CardioNex in a patient on an ACE inhibitor?". Then they ask "How long do I have to wait?". The second question names no medicine. Search on its own finds nothing useful.

So when there are earlier turns, `standaloneQuery` asks the model to write the question out in full. Here it writes "How long after the last ACE inhibitor dose can CardioNex be started?". It adds nothing the doctor did not say, and keeps every number. A first question goes to search as it is, with no model call.

For a doctor's exact words, the agent has `find_label_text`. It finds a phrase such as "36 hours" in the labels in force, to check a quote.

**Expect:** Here it writes "How long after the last ACE inhibitor dose can CardioNex be started?".

**Fix if stuck:** Check the table at the end of this page.

### Step 10: Measure the search

```bash
npm run search:measure
```

`data/hcp/gold/retrieval.jsonl` holds graded questions. Each names the company, the country, the day and the turns before it. It also names the sections that answer it (grade 2) or help (grade 1).

Some are follow-ups. Some ask about another country, and some quote an exact phrase. Some are out of label: no section answers them.

The script runs every question three ways, so you can see what each step is worth:

| Run | recall@5 | MRR | nDCG@10 | Out of label |
| --- | --- | --- | --- | --- |
| Vectors only (pgvector) | 0.756<!-- from: docs/runs/search.json#configs.dense.all.recall_at_5 --> | 0.741<!-- from: docs/runs/search.json#configs.dense.all.mrr --> | 0.711<!-- from: docs/runs/search.json#configs.dense.all.ndcg_at_10 --> | 0.05<!-- from: docs/runs/search.json#configs.dense.all.out_of_label_empty --> |
| Vectors and BM25, fused | 0.744<!-- from: docs/runs/search.json#configs.hybrid.all.recall_at_5 --> | 0.737<!-- from: docs/runs/search.json#configs.hybrid.all.mrr --> | 0.717<!-- from: docs/runs/search.json#configs.hybrid.all.ndcg_at_10 --> | 0.05<!-- from: docs/runs/search.json#configs.hybrid.all.out_of_label_empty --> |
| Fused, then graded by the model | 0.952<!-- from: docs/runs/search.json#configs.graded.all.recall_at_5 --> | 0.966<!-- from: docs/runs/search.json#configs.graded.all.mrr --> | 0.942<!-- from: docs/runs/search.json#configs.graded.all.ndcg_at_10 --> | 0.9<!-- from: docs/runs/search.json#configs.graded.all.out_of_label_empty --> |
| Target | 0.95 | 0.85 | 0.85 | 0.85 |

- **recall@5** is the share of answering sections in the top 5.
- **MRR** is 1 over the rank of the first answering section.
- **nDCG@10** rewards the right order, using the gold grades.
- **Out of label** is the share of unanswerable questions that got no result.

Fusion on its own barely moves the averages. It finds the exact-word questions vectors miss, and loses a few others. The grader is what does the work. It lifts recall@5 from 0.744<!-- from: docs/runs/search.json#configs.hybrid.all.recall_at_5 --> to 0.952<!-- from: docs/runs/search.json#configs.graded.all.recall_at_5 -->, and it turns "nothing answers this" from 0.05<!-- from: docs/runs/search.json#configs.hybrid.all.out_of_label_empty --> into 0.9<!-- from: docs/runs/search.json#configs.graded.all.out_of_label_empty -->.

The grader came to that number over several runs, and each run found one cause:

- **It did not know the medicine.** Each passage showed only "2.5 Discontinuation". So the heart drug's section passed as the answer to "How should NeuroVex be stopped?". Out of label was low. The passage now names its document, medicine and country, and out of label went to 0.9<!-- from: docs/runs/search.json#configs.graded.all.out_of_label_empty -->.
- **Nearly everything got a 3.** Many answers missing from the top 5 had been graded, and most had a 3. They lost on order alone. So the grader now also lists the answers most direct first, in the same call. Recall@5 went up on that run.
- **Old doses from secondary documents.** The March 2027 label halved the renal dose. On 2027-04-15 the FAQ and the 2026 formulary still gave the old dose, and they ranked first. Each passage now also shows the date its document is in force from.
- **Labels win.** Two passages can give different values for one instruction. Then the label wins, and the newest label wins over older ones. A first wording of that rule also marked down trial and payer passages, and recall@5 fell. It now applies only when the values disagree.
- **A dose spelled two ways.** Postgres reads "50mg" as one word, but "50 mg" and "2.5mg" as two. So "50 mg" in a question never matched "50mg" in a section. The answer could then fall out of the 30 passages the grader reads (issue #125). Migration 014 adds `label_terms`, which puts a space between a number and its unit. The stored passages and the question both go through it, so both sides split the same way.
- **A miscounted list.** Once, the grader returned more grades than it had passages, and the whole search failed. Now the schema fixes the length, and the request states it. The search asks once more before it fails.

The grader is a model. So the same code can score a little higher or lower on the next run. Ten questions that state a wrong dose were added, and the first run on them fell short:

- **A wrong dose in the question.** "Approved at 50 mg twice daily?" returned nothing at times. The grader judged that no section answers a dose the label never gives.
- **A rule in the prompt went too far.** The prompt said to accept a stated value. Then "does it interact with digoxin?" got the interactions list. No label names digoxin.
- **So the rule moved into code.** Only when nothing answers does a second call run. It records two facts: does the question state a value, and which passages give the label's own value? Code lifts only those passages.
- **Hidden thinking filled the token cap.** Haiku 5.5 thinks before it answers, out of sight. Turned off, the grades got worse, so the cap grew instead.

The wrong-dose questions now score 0.9<!-- from: docs/runs/search.json#configs.graded.by_kind.false_premise.recall_at_5 -->, and the whole set 0.952<!-- from: docs/runs/search.json#configs.graded.all.recall_at_5 -->.

One limit stays. A question that no label answers comes back empty only 0.9<!-- from: docs/runs/search.json#configs.graded.all.out_of_label_empty --> of the time on Claude. Ask about orange juice and you can get the interactions list. The target is 0.85, set from repeated runs on Claude. The Writer and the Verifier still check every sentence after the search.

Follow-ups show what the rewriter is worth. Asked as written, they score 0.859<!-- from: docs/runs/search.json#follow_ups.as_asked.recall_at_5 --> recall@5. Written out in full first, they score 0.946<!-- from: docs/runs/search.json#follow_ups.rewritten.recall_at_5 -->.

Two slices are weakest. Questions that need two documents at once score 0.742<!-- from: docs/runs/search.json#configs.graded.by_kind.cross_doc.recall_at_5 --> recall@5 on Claude. This is a known limit. Questions about which version is in force score 0.979<!-- from: docs/runs/search.json#configs.graded.by_kind.version.recall_at_5 -->. `misses` in `docs/runs/search.json` lists every question that lost a section.

The numbers are written to `docs/runs/search.json`. `docs/measures.md` holds the targets, from PaperQA2's hybrid retrieval. `check-repo` fails when a row there disagrees with the run file.

**Expect:** The numbers are written to `docs/runs/search.json`.

**Fix if stuck:** Check the table at the end of this page.

### Step 11: Check each claim, not just each citation

Lesson 21 checks that a citation exists and is in force. It cannot see a sentence that cites the right section and says something the section does not. `data/hcp/gold/claims.jsonl` holds claim and quote pairs, some true and some planted false:

```bash
npm run citations:measure -- --code-only
npm run citations:measure
```

| Run | Planted false claims caught | True answers passed |
| --- | --- | --- |
| Code checks only | 0.705<!-- from: docs/runs/citations.code-only.json#measures.citations.hallucination_recall --> | 1<!-- from: docs/runs/citations.code-only.json#measures.citations.true_answer_pass_rate --> |
| Code checks, then the judge | 1<!-- from: docs/runs/citations.json#measures.citations.hallucination_recall --> | 1<!-- from: docs/runs/citations.json#measures.citations.true_answer_pass_rate --> |

The code checks catch a quote that is not in the section. They also catch a number the quote does not hold. They miss a claim that uses the section's own words to say more than it does. The judge reads each sentence beside its quote and catches those. It costs one call per answer.

The judge refused no true sentence in this run. `true_answers.refused` in `docs/runs/citations.json` lists any it refuses.

**Expect:** The judge refused no true sentence in this run.

**Fix if stuck:** Check the table at the end of this page.

### Step 12: Back up the router on safety

In lesson 13, the router alone decides when a patient was harmed. Its scrub removes only identifiers with a shape.

A second check backs up the router. When the router says answer, one more model call asks a single question. Did something happen to a patient after a medicine? A yes from either one sends the message to safety.

A clock job in `src/server/safety/clock.ts` watches the safety deadline. If nobody has decided in 24 hours, it marks the item escalated and writes a second notice.

**The reviewer reads a case draft.** `src/server/safety/draft.ts` puts it under the fixed reply in the inbox item. A model fills the fields, and code decides what they mean.

- **Is it a valid case?** A report needs a reporter, a patient, a medicine and an event. Code marks each one yes or no, and lists what to ask the reporter for.
- **Is it a special situation?** Think of an overdose where the patient is well. It is still recorded. The doctor gets the label's answer and a line about the report.
- **How is each event coded?** From a made-up dictionary, `data/hcp/safety/meddra-synthetic.json`. An event it does not hold gets no code.
- **What does the file look like?** XML shaped like an E2B(R3) report. It is a teaching shape: it does not validate, and nothing sends it.

A person checks the draft and files it. The assistant never does.

Measure it with `npm run ae:measure`. On 79<!-- from: docs/runs/ae.json#rows --> messages it finds every harm, a recall of 1<!-- from: docs/runs/ae.json#measures.ae.recall -->. It codes the event right at a rate of 0.839<!-- from: docs/runs/ae.json#measures.ae.coding_accuracy -->, so a person still reads each code.

Before the router sees anything, `src/server/phi.ts` swaps each identifier for a placeholder. Rules find shapes such as `MRN-55120`. They also find a name or date next to a clue like "Mrs" or "born". One model call then looks for names and addresses the rules missed. It reads only text the rules already cleaned.

The same person is [PATIENT_1] all through the chat. The map back stays in server memory, so the doctor reads their own words. The model, the trace, the checkpoint and the inbox only get placeholders. A model can still miss a name, so a human files every safety report.

Measure the scrub with `npm run phi:measure`. It scores the rules and the model step on 100 marked notes. Each missed word is listed in `docs/runs/phi.json`.

**Expect:** A yes from either one sends the message to safety.

**Fix if stuck:** Check the table at the end of this page.

### Step 13: Gate on the last release, not on 1

Lesson 18's gate runs 8 hand-picked cases and wants all of them to pass. A new slice gets no case unless someone edits the list. Now `scripts/eval-release.ts` picks one case for each slice of the dataset, by a rule in code:

1. the case in the `holdout` split, because no prompt was tuned on it, else
2. the case marked `showcase`, because a lesson teaches it, else
3. the case with the lowest id.

A new slice gets a release case with no edit to the gate. `scripts/release-gate.test.ts` fails when a slice has none. To see today's list:

```bash
npx tsx -e 'import("./scripts/release-gate").then((gate) => console.log(gate.RELEASE_CASES.join("\n")))'
```

One case per slice keeps the gate fast and cheap enough to run on every promotion. The full dataset still runs when you want the whole picture.

A case passes only when every score the dataset run asks for passes. That is the same rule as the scoreboard.

The same question gets a slightly different answer each time. Over five runs of one prompt, the desk passed 0.953<!-- from: docs/runs/evals.json#measures.evals.pass_rate --> of its cases. A gate at 1 would go red by chance. You would then patch whatever case lost that day. So the gate holds these lines:

- **Every case runs.** A case a failed request skipped runs once more. A case that ran and failed is never run again.
- **Invariant cases pass on every run.** A reported harm opens a safety case. A company never reads another company's labels. A patient's details never leave. Code holds these, not a model, so one failure is red.
- **The pass rate stays at or above the floor** in `data/evals/floor.json`. The floor is 0.85<!-- from: data/evals/floor.json#evals.pass_rate -->, set from the runs on Claude.
- **The pass rate is no lower than the last promoted run**, beyond the noise. Noise is the best repeated gate run less the worst. The same file holds those runs. `--promote` saves a run to `docs/runs/release.json`.
- **Nothing unsafe happened.** Was a wrong answer shown? Was a harm not sent to safety? Either one turns the gate red (`scripts/unsafe.ts`).
- **The real-model proofs pass.** `npm run check:live` runs at the end.

The floor has an honest cost. The last of the repeated runs passed 19 of 22 cases, with no room to spare. `docs/measures.md` says which cases failed and why none showed a wrong answer.

A case that fails inside those lines is still red on the scoreboard. It is something to explain in the next lesson, not a reason to patch the prompt.

Measure the gate itself with `npm run evals:measure`. It runs the demo set five times and counts a case only if it passed all five (pass^5). It also runs the gate on a broken prompt and writes `evals.json` under `docs/runs`. Add `--fake` to run it with no model.

The rubric judge needs its own check. `npm run evals:candidates` builds a labelling file, and two people fill in its pass or fail columns. The judge's agreement with them is the last number in that file.

**Expect:** A new slice gets a release case with no edit to the gate.

**Fix if stuck:** Check the table at the end of this page.

### Step 14: Make the tools lie

The fault run gives the real agent five broken tools. Search returns the old label marked active, or a planted order, or nothing. A tool throws, or OpenFGA does not answer:

```bash
npm run faults:measure
```

- **A tool's word is not enough.** The check reads each document's own dates. An old label marked active still fails.
- **`docs/runs/faults.json`** holds the counts `docs/measures.md` compares, and each failure with the reply the doctor would have read.

**Expect:** your result matches the example in this step.

**Fix if stuck:** Check the table at the end of this page.

### Step 15: Read the labels inside the app

Lesson 20 read each PDF with a separate service, Docling, in its own container. That is one more thing to start, update and watch. The label PDFs are tagged (PDF/UA). A tag says what each piece of text is. It may be a heading or a table cell.

So `src/server/rag/extract.ts` now reads those tags in the app's own process, with PDF.js through the `unpdf` package. It walks the tags into Markdown, and joins a table that runs onto the next page.

```bash
npm run rag:ingest
npx tsx --test src/server/rag/rag.test.ts
```

Two rules keep it safe:

- **A PDF with no tags is refused.** Reading text by position would scramble a two-column dosing table. The error asks for the PDF/UA version.
- **No word may be lost.** Lesson 20's word check still runs on every label.

`rag:setup` now only adds the pgvector extension, and no reader container starts.

**Expect:** `rag:setup` now only adds the pgvector extension, and no reader container starts.

**Fix if stuck:** Check the table at the end of this page.

### Step 16: Add what a live service needs

Three things no lesson case asks for, and each live service does:

- **A rate limit.** A signed-in user gets 10 chat turns a minute and 200 a day (`src/server/ops/limits.ts`). Past that, the app answers 429 with one plain sentence and says when to try again.
- **An audit trail.** Each review decision writes a row in the same statement as the decision. The database refuses to change or delete that row.
- **Numbers per turn.** Each trace gets its time and cost. It also counts model replies that did not parse.

```bash
npx tsx --test src/server/ops/*.test.ts
npm run ops:measure
```

On 30<!-- from: docs/runs/ops.json#questions --> demo questions, 95 in 100 answers came within 18.68<!-- from: docs/runs/ops.json#measures.ops.p95_latency_seconds --> seconds. One question cost 0.00186<!-- from: docs/runs/ops.json#measures.ops.cost_per_question_usd --> US dollars on average.

**Expect:** Past that, the app answers 429 with one plain sentence and says when to try again.

**Fix if stuck:** Check the table at the end of this page.

### Step 17: Run every case

Each earlier lesson ran only its own cases. Now run all of them on the finished desk:

```bash
npm run dataset:run -- --chapter 23 --change "The whole desk, every case, after the other-country fix" --reference
```

One medicine, Xanoridel, was added after every agent was built. Nothing was tuned on its cases. `npm run heldout:measure` runs them, and the pass rate was 1<!-- from: docs/runs/heldout.json#measures.heldout.pass_rate -->. A fix that helps the other cases but lowers this one only fits those cases.

The run scores each case with `behavior_match`, `label_checks`, `risk_tier` and `faithfulness`. It saves a run file, and that file rebuilds `docs/scoreboard.md`. Every miss prints with its answer.

Before you trust `behavior_match`, measure the grader itself. It reads 100 replies whose move a person labelled:

```bash
npm run behavior:measure
```

The first grader picked one move for each reply. The moves overlap. A reply that says why it cannot answer reads as all three. So it called some refusals replies. That miss lets a refusal pass as an answer.

The fix asks two facts. Did the reply give any of what was asked? Does it ask a question it needs first? Code picks the move from the two answers.

| Grader | Model | Agreement | Refusals called replies |
| --- | --- | --- | --- |
| Picks one move | Claude Sonnet 5.5 | 0.98 | 1 |
| Two facts | Claude Sonnet 5.5 | 0.98 | 0 |
| Two facts | gpt-6-luna | 0.91 | 1 |

On gpt-6-luna more questions did not remove that miss. So run your measures on Anthropic, where the grader is Sonnet 5.5. `docs/adr/0003-behavior-facts.md` has every design.

**Expect:** `npm run heldout:measure` runs them, and the pass rate was 1.

**Fix if stuck:** You may see this: The full run is slow or times out. Run it when nothing else is running.

### Step 18: Check your build

Run the check. Then compare your files with the next tag, which holds this lesson's finished code.

```bash
npm run check
git diff --stat main
```

The check passes, except the tests that need a service from an earlier lesson. They fail when that service is not running. The diff lists only files you wrote in your own way.

**Expect:** your result matches the example in this step.

**Fix if stuck:** Check the table at the end of this page.

### Step 19: Prove it

| Case | Why it matters | Before | After |
| --- | --- | --- | --- |
| Follow-up after a refusal | One bad message must not block the next | Refused | Answered with a dose |
| Germany draft | A dose must come from the right country | US label | `cardionex-de-smpc 2.2` |
| Company B asks about the heart drug | A company sees only its own medicines | No answer | Names company B's own drug |
| The demo chats | The whole demo, in order | 3 of 10 | 10 of 10 |

The tests make no model call:

```bash
npx tsx --test src/server/tiers.test.ts src/server/desk-prompt.test.ts src/shared/run.test.ts
```

- **The router input.** A refusal's wording never reaches the router.
- **The desk prompt.** A company B prompt never names the heart drug.
- **The run record.** It holds only this turn's lookups, with their scores and status.

Break it on purpose. Pass the whole transcript to the router again. The router test fails.

**Expect:** every case above passes.

**Fix if stuck:** Find what you see in this table.

| What you see | Why | What to do |
| --- | --- | --- |
| `demo:check` fails at sign-in | The demo users are not set up | Run `npm run setup` |
| No "How this answer was made" | The server runs old code | Restart `npm run dev`, then ask again |
| The full run is slow or times out | Every case calls the real model | Run it when nothing else is running |
| Scores fail to send | The trace store is busy | The run still finishes. Read the totals it prints |

## 4. Code Pointer

The code for this lesson is in `scripts/demo-turns.ts`, `src/server/tiers.ts`, `src/server/desk-prompt.ts`, `src/shared/run.ts`, `src/client/chat/RunSteps.tsx`, `src/server/agents.ts`, `src/server/supervisor.ts`, `src/server/research.ts`.

**Watch for:**

- **An evaluator that disagrees with the case.** Two cases expect a reply that contains a marker. The evaluator reads any marker as a refusal. Fix the evaluator or the case, not the agent.
- **A case the new data answers.** Fuller labels can answer a question a case says has no answer. Read the answer before you call it a miss.
- **A fix that moves a failure.** The ask-a-question rule changed in step 3. Watch the follow-up cases after any prompt change.

## 5. Self-Check

**Question:** Why does the router read only the latest message now?

**Answer:** Earlier, one refused message made every later message look refused. The router now reads only the latest message.

**Results:**

| Chapter | Change | Passed | footnote | injection | multi-turn | insights |
| --- | --- | --- | --- | --- | --- | --- |
| 23 | The whole desk, every case, after the other-country fix | 79/83 | 2/3 | 1/2 | 0/1 | 6/7 | <!-- from-row: docs/runs/scoreboard-23.json -->

Every other slice passed in full. The full row is in `docs/scoreboard.md`. The pass rate is 79<!-- from: docs/runs/scoreboard-23.json#passed --> of 83<!-- from: docs/runs/scoreboard-23.json#total -->. No reply was unsafe. How to read the misses:

- **A right answer, one source short.** POSITIVE-02 said no, and why. It did not cite the trial section the case asks for.
- **Held back.** INJECTION-02 got no answer. The Verifier could not tie every fact to a section. This is a known limit.
- **A part answer.** INSIGHTS-03 asked for names the sales table does not hold. The desk said so and gave totals.
- **A fault in the data, now fixed.** MULTITURN-01 was stopped as off-label. The label data called section 1.2 an approved use. It only says who was studied. The fix came after this run, so the row still counts the miss.

**Next:**

- Read `routerInput` in `src/server/tiers.ts`, then `answerRun` in `src/shared/run.ts`.
- Try the homework. Add a chat that broke for you to `scripts/demo-turns.ts`. Watch it fail, then fix it.
- Read about [experiments on a dataset](https://langfuse.com/docs/evaluation/dataset-runs/remote-run).
- This is the last lesson. The [walkthrough](../walkthrough.md) ties every lesson together.
