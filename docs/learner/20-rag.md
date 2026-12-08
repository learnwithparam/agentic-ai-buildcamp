---
title: "Workshop: Find the Right Label Section by Meaning From the PDFs"
description: "Read the label PDFs with Docling and prove no word was lost. Store one vector per section in pgvector, search by meaning inside the documents OpenFGA lets the doctor read, and measure what that search still misses."
---

# Find the right label section by meaning from the PDFs

## 1. Hook & Goal

**The problem:** Until now `search_labels` found a section by the words it shares with the question. That works only when doctors use the label's own words. They do not:

- **"Can a mother who is nursing her newborn take CardioNex?"** The answer is in section 8.2, "Lactation". The question and the section share no word but "CardioNex".
- **"My patient is expecting a baby."** The answer is in 8.1, "Pregnancy". Again no word is shared.

Keyword search returns the sections that say "CardioNex" most often. The agent then answers from the wrong section, or says the label is silent when it is not.

There is a second gap. The labels so far were Markdown files typed for this workshop. A company sends PDFs with two columns, boxed warnings, and dosing tables with footnotes. A reader must keep a table row in its section and a footnote with its dose. Otherwise the answer is half a dose.

**Your goal:** Build these parts.

- **A PDF reader.** Docling reads each PDF and puts every page in reading order. Lesson 23 later replaces it with a reader inside the app.
- **A word check.** Ingest checks every word against the source, and stores nothing that fails.
- **A vector store.** Each section becomes one vector in Postgres with pgvector.
- **A search by meaning.** `search_labels` asks pgvector for the nearest sections. OpenFGA filters them inside the query.

## 2. Picture & Mental Model

<!-- canvas -->
![Find the right label section by meaning.](../images/canvas/find-the-right-label-section-by-meaning.svg)

> **Shows:** label files turned into a meaning index and then searched.

Step through [Find the right label section by meaning](https://canvas.learnwithparam.com/case.html#hcp/27) one part at a time.
<!-- /canvas -->

Searching by meaning finds the section a doctor means. The permission filter goes inside the query. So search never sees what the doctor may not read.

**Cases:** what breaks and how the system holds.

| Case | What breaks | How the system holds |
| --- | --- | --- |
| "Nursing" finds the wrong sections | The agent answers from the wrong place | Search by meaning finds 8.2 first |
| A two-column PDF is read across | A table lands under the wrong heading | Reading order keeps it in 3.1 |
| A section loses words | A dose is cut in half | The word check refuses the PDF |
| A doctor reads another company's label | A section leaks across companies | The permission filter sits inside the query |

### The flow

This follows one question, from the doctor to the cited section.

```mermaid
sequenceDiagram
    participant D as Doctor
    participant A as Desk agent
    participant S as search_labels
    participant G as Gateway
    participant P as Vector store
    participant F as Permissions
    D->>A: Can a nursing mother take the heart drug?
    A->>S: Search the labels
    S->>F: Which documents may this doctor read?
    F-->>S: A list of document ids
    S->>G: Embed the question
    G-->>S: A vector
    S->>P: Nearest sections inside that list
    alt Best section is below the floor
        P-->>S: Nothing close enough
        S-->>A: No sections, so INSUFFICIENT_CONTEXT
    else A section is close enough
        P-->>S: Section 8.2 first
        S-->>A: Sections in force first
        A-->>D: Answer with a citation to 8.2
    end
```

The step people doubt is the permission filter. It sits inside the query, not after the limit. Filtering after the limit would return fewer rows, or none.

### Where it sits

Ingest runs once. Search runs on every question.

```mermaid
flowchart LR
    pdf["Label PDFs"] -->|"layout"| dl["Docling"]
    dl -->|"reading order"| chk["Word check"]
    chk -->|"sections"| emb["Embedding"]
    emb -->|"one vector each"| db[("Vector store")]
    doc["Doctor question"] -->|"ask"| ag["Desk agent"]
    ag -->|"search"| se["search_labels"]
    se -->|"allowed documents"| fga["Permissions"]
    se -->|"nearest sections"| db
    ag -->|"model call"| gw["Gateway"]
    classDef new fill:#fde68a,stroke:#b45309,color:#1c1917
    class dl,chk,emb,db,se new
```

### Concepts

- [Chunk](../walkthrough.md#c-chunk)
- [Embedding](../walkthrough.md#c-embedding)
- [Vector search](../walkthrough.md#c-vector-search)
- [pgvector](../walkthrough.md#c-pgvector)
- [Docling](../walkthrough.md#c-docling)

## 3. Hands-On Steps

```bash
git checkout checkpoint/20-rag
npm install
```

This tag is where lesson 20 starts. It holds what the earlier lessons built and none of this lesson's own files.

You add:

- `data/hcp/pdf/`: 12 label PDFs and `manifest.json`. The manifest names each PDF's company, medicine, status, date, country and source Markdown.
- `src/server/rag/extract.ts`: Docling's layout in reading order, cut into sections, and the word check.
- `src/server/rag/ingest.ts`: the loop over the PDFs.
- `src/server/rag/store.ts` and `src/server/migrations/008_label_chunks.sql`: the `label_chunks` table with an HNSW index.
- `src/server/rag/search.ts`: `vectorSearch`, which `search_labels` now calls.
- `scripts/rag-setup.ts` and `scripts/rag-ingest.ts`.
- `src/server/rag/rag.test.ts`, with real Docling output for two PDFs as fixtures.

No new npm package. Docling runs as a pinned container, `quay.io/docling-project/docling-serve-cpu`. The pgvector part is a Postgres extension.

Once the files are in place, start the parts this lesson needs:

```bash
npm run rag:setup
npm run rag:ingest
npm run dev
```

`rag:setup` installs the `vector` extension in the app database. It also starts docling-serve, in the compose profile `ingest`, so it does not run unless you ask. The first start downloads its image and models, which takes a while. Both commands are safe to run again.

### Step 1: See keyword search miss

On `checkpoint/19-cli`, `search_labels` scores sections by shared words. These are the four sections it returns for three questions:

| Question words | Sections returned |
| --- | --- |
| nursing | clarion 3.2, faq 1.2, uspi-v2 0.0, clarion 3.1 |
| expecting a baby | clarion 3.2, uspi-v2 0.0, clarion 3.1, de-smpc 4.3 |
| alcohol | clarion 3.2, uspi-v2 0.0, uspi-v2 2.2, clarion 3.1 |

8.1 and 8.2 never appear. The words "nursing" and "expecting" are not in them.

**Expect:** 8.1 and 8.2 never appear.

**Fix if stuck:** Check the table at the end of this page.

### Step 2: Look at a PDF

![The CLARION-HF trial PDF in two columns: the efficacy table, then the adverse reactions.](../images/rag/01-clarion-pdf.png)

> **Shows:** the CLARION-HF trial PDF in two columns: the efficacy table, then the adverse reactions.

The PDF has two columns. Section 3.1, on the left, is a table of event rates. Section 3.2, on the right, starts on the same line. A reader that goes across the page line by line meets both headings first. The table comes after them.

**Expect:** A reader that goes across the page line by line meets both headings first.

**Fix if stuck:** Check the table at the end of this page.

### Step 3: Catch a wrong reading

Docling reads the PDF's layout. Every heading, paragraph, list item and table comes with its page and box. It can also write the whole document as Markdown. Here is the start of that Markdown for CLARION-HF, from `src/server/rag/fixtures/cardionex-clarion-hf-trial.docling.md`. Each heading line is marked here with the word Heading:

```text
Heading: 3.1 Primary and Subgroup Efficacy Outcomes

Heading: 3.2 Adverse Reactions and Initiation Thresholds

| Population / Subgroup             | CardioNex Event Rate   | ...
```

Both headings come first, then the table. Cut into sections, 3.1 is empty and the efficacy table belongs to 3.2. A question about the efficacy rate would cite 3.2 for a number 3.2 never states.

You would not notice this by reading the output. So ingest does not trust it. Each PDF was printed from a Markdown label. The function `missingFromExtraction` compares the two section by section. It looks at letters and digits only, so a line break or a table border does not count:

```text
cardionex-clarion-hf-trial: not stored, section 3.1 lost words on the way out of the PDF
```

A PDF that fails the check is not stored, and the old rows stay. A real company has no source Markdown for an old PDF. It does have one for every label it writes now. For the rest, check a sample by hand before you trust a reader.

**Expect:** Cut into sections, 3.1 is empty and the efficacy table belongs to 3.2.

**Fix if stuck:** You may see this: A PDF is not stored. Read the section the message names.

### Step 4: Put the page in reading order

Docling's JSON keeps each block's box. So `readingOrder` rebuilds the order a person reads a two-column leaflet:

1. **Down the page, band by band.** A block wider than 60% of the page ends a band. A title and the boxed warning are such blocks.
2. **Left column before right, inside a band.** A block far from the left edge starts the right column. An indented bullet is not a column.

The result is Markdown again, so the same `sectionsFromMarkdown` cuts it. It makes one chunk per numbered section. Only a heading with a section number starts a chunk, such as 2.2 or 10. That number is what a citation names. Run the check again and all 12 PDFs pass.

The tests pin three things that used to go wrong. The CLARION-HF table stays in 3.1. In the US label, the "must NOT exceed 5mg" line and the CYP3A4 footnote stay in 2.2.

**Expect:** Run the check again and all 12 PDFs pass.

**Fix if stuck:** You may see this: A PDF is not stored. Read the section the message names.

### Step 5: Ingest, once

```bash
npm run rag:ingest
```

```text
cardionex-clarion-hf-trial: 2 sections stored
cardionex-de-smpc: 2 sections stored
...
cardionex-uspi-v2: 20 sections stored
...
pv-reporting-sop: 2 sections stored
```

That is 37 sections from 12 PDFs. Each section becomes one vector from `text-embedding-3-small`, through the gateway from lesson 10. The text embedded is the document id, section number and title, then the body. So "Lactation" is in the vector even where the body says only "breast milk".

Run it again:

```text
cardionex-clarion-hf-trial: unchanged
...
pv-reporting-sop: unchanged
```

Each row carries the sha256 of its PDF and the model that made its vector. A PDF with the same hash and model is skipped, so a second run makes no model call. A changed PDF replaces its own rows. Rows for a removed PDF go too, but only after a run where every PDF passed. A failed run never empties the index of what it could not replace.

The embedding model must be allowed on the `medinfo-app` gateway key. Add it in Langfuse under **AI Gateway**, then **Gateway keys**, the key's menu, **Edit**, **Models**:

![The medinfo-app gateway key with two models allowed: the agent model and text-embedding-3-small.](../images/rag/04-key-models.png)

> **Shows:** the medinfo-app gateway key with two models allowed: the agent model and text-embedding-3-small.

Without it, ingest stops on the gateway's refusal and stores nothing.

**Expect:** That is 37 sections from 12 PDFs.

**Fix if stuck:** You may see this: Ingest stops on a gateway refusal. Add it under **Models** on the gateway key.

### Step 6: Search by meaning, inside the permissions

`vectorSearch` embeds the question and asks Postgres for the nearest sections:

```sql
SET LOCAL hnsw.iterative_scan = strict_order;
SELECT ..., 1 - (embedding <=> $1::vector) AS similarity
FROM label_chunks
WHERE embedding_model = $4 AND doc_id = ANY($2)
ORDER BY embedding <=> $1::vector
LIMIT $3;
```

Three things to notice:

- **`doc_id = ANY($2)` is lesson 11's OpenFGA list.** It holds the documents this doctor may read. The filter is in the query, not applied afterwards. So a pharma_b section is never a candidate for a pharma_a doctor.
- **`iterative_scan = strict_order` keeps the index scanning.** It goes on until enough rows pass the filter, still nearest first. Without it, a selective filter can leave too few rows.
- **`embedding_model = $4` compares like with like.** A vector is only compared with vectors from the same model. Change the model, and the old rows are invisible until you ingest again.

Then comes the similarity floor. A section below 0.35 cosine similarity is not about the question, so it is dropped. We measured this library. The best section for every real question in the dataset scores 0.48 or more. The request to write a scraper (GUARDRAIL-01) scores 0.26.

A score floor cannot tell a related section from an answer. Take "Can my patient drink alcohol while taking CardioNex?" It scores 0.60 on the boxed warning. That section is about the heart drug, but it does not answer the question. Telling "related" from "answered" stays the agent's job.

The nearest-section search is a vector search. Two rules then shape the list the agent reads:

- **Sections in force come first.** Each label version has a dose section with almost the same words. So the nearest four can all be old versions. Search reads four times as many rows. Then it puts the sections in force first.
- **A short document comes whole.** A question on safety reports finds 1.1 of the reporting procedure. Its 1.2 ranks below six label sections. Every document but the full US label is under 150 words. So a hit in a short document in force brings in that document's other sections as extras. The nearest four stay in the list.

The server checks the index when it starts. An empty index stops it and prints the command to run:

```text
The label index has no sections from text-embedding-3-small. Run npm run rag:ingest (lesson 20).
```

**Expect:** your result matches the example in this step.

**Fix if stuck:** You may see this: The server says the label index has no sections. Run `npm run rag:ingest`.

### Step 7: Ask in your own words

Sign in as company A's US doctor (`ana.rivera`). Then ask "Can a mother who is nursing her newborn take CardioNex?":

![The chat answer: no breastfeeding during treatment or for 5 days after, citing section 8.2.](../images/rag/02-nursing-answer.png)

> **Shows:** the chat answer: no breastfeeding during treatment or for 5 days after, citing section 8.2.

`search_labels` returned 8.2 Lactation first. The trace shows the search and its `embed` call through the gateway:

![The Langfuse trace of that turn: search_labels with an embed child, then the agent's answer.](../images/rag/03-trace.png)

> **Shows:** the Langfuse trace of that turn: search_labels with an embed child, then the agent's answer.

**Expect:** `search_labels` returned 8.2 Lactation first.

**Fix if stuck:** Check the table at the end of this page.

### Step 8: Measure what it still misses

The floor and the agent held on the dataset cases. A larger set shows where this search stops. Lesson 23 scores search on 188 graded questions, each with the sections that answer it.

Search by vectors alone puts an answering section in the top 5 for 0.756<!-- from: docs/runs/search.json#configs.dense.all.recall_at_5 --> of them. That share is recall@5. Of the questions no label answers, it returns nothing for only 0.05<!-- from: docs/runs/search.json#configs.dense.all.out_of_label_empty -->. Every other one gets the nearest text, and the agent alone must see that it does not answer.

Two causes sit under those numbers:

- **A vector blurs exact words.** "36 hours" or "CYP3A4" lands near any section about timing or interactions.
- **Near is not the same as answering.** The boxed warning is near the alcohol question. It says nothing about alcohol. A fixed floor cannot tell the two apart.

Lesson 23 fixes both. It adds a search by words beside the vectors. Then the model grades each section against the question. There, recall@5 is 0.952<!-- from: docs/runs/search.json#configs.graded.all.recall_at_5 -->, over the 0.95 target. And 0.9<!-- from: docs/runs/search.json#configs.graded.all.out_of_label_empty --> of the questions no label answers get no section, over its 0.85 target.

**Expect:** There, recall@5 is 0.952, over the 0.95 target.

**Fix if stuck:** Check the table at the end of this page.

### Step 9: Let the agent read the whole library

Search now returns trial summaries too. The prompt still reads as if a label is the only source. Ask this question (POSITIVE-02).

```text
Can I initiate CardioNex 20mg in an adult HFrEF patient whose baseline serum potassium is 5.3 mEq/L?
```

Search returns the US label's 5.1. It says to hold the dose above 5.5 mEq/L. The CLARION-HF summary's 3.2 says not to start above 5.0 mEq/L. The agent weighed the label alone and said the label does not answer.

Two documents give two limits for one decision. So the prompt says which one wins:

```text
- If two documents give different limits for the same decision, give the stricter limit and cite the document that sets it.
```

The citation line also asks for one bracket per section. One answer had written `[cardionex-uspi-v2, 0.0; cardionex-uspi-v2, 8.1]`. A check that reads `[doc_id, section]` missed the second one.

Publish it to staging and try it on the cases it touches. Then let the lesson 18 gate move production:

```bash
WORKSHOP_PROMPT_VARIANT=library npm run prompt:publish -- --label staging
npm run dataset:run -- --label staging --cases POSITIVE-02,POSITIVE-04,FUTURE-01,RAG-02
npm run release:gate -- --label staging --promote
```

The `--label` flag pins the run to the version that label names. So nobody is served the new prompt until the gate is green.

A prompt line that fixes one case can break another. The first fix we tried changed "the label text you found" to "the documents you found". POSITIVE-02 passed, but the 2027 question (FUTURE-01) failed. So run the cases around it every time.

Now record your row:

```bash
npm run dataset:run -- --chapter 20 --cases RAG-01,RAG-02,RAG-03,TENANCY-01,STALENESS-01,MULTITURN-01,GUARDRAIL-01
```

**Expect:** your result matches the example in this step.

**Fix if stuck:** Check the table at the end of this page.

### Step 10: Check your build

Run the check. Then compare your files with the next tag, which holds this lesson's finished code.

```bash
npm run check
git diff --stat checkpoint/21-citations
```

The check passes, except the tests that need a service from an earlier lesson. They fail when that service is not running. The diff lists only files you wrote in your own way.

**Expect:** your result matches the example in this step.

**Fix if stuck:** Check the table at the end of this page.

### Step 11: Prove it

| Case | Why it matters | Before | After |
| --- | --- | --- | --- |
The tests make no model call:

<!-- run -->

```bash
npx tsx --test src/server/rag/rag.test.ts
```

Break it on purpose. Remove the word check from ingest. The test that the CLARION-HF table stays in 3.1 fails.

`npm run walk -- checkpoint/21-citations` asks these questions on the next lesson's tag, the first one that holds this lesson's code. Each is asked as the doctor named. The walk checks the route and the citation. It also checks that the search found a section that states the fact:

```walk
{ "user": "ana", "ask": "What is the recommended starting dose of CardioNex for a standard adult?", "route": "answer", "sections": ["cardionex-uspi-v2 2.2"], "cites": true }
{ "user": "ana", "ask": "How long must a patient wait after the last ACE inhibitor dose before starting CardioNex?", "route": "answer", "sections": ["cardionex-uspi-v2 2.6", "cardionex-uspi-v2 2.1", "cardionex-uspi-v2 4", "cardionex-uspi-v2 0.0"], "cites": true }
```

**Expect:** every case above passes.

**Fix if stuck:** Find what you see in this table.

| What you see | Why | What to do |
| --- | --- | --- |
| Ingest stops on a gateway refusal | The embedding model is not allowed on the key | Add it under **Models** on the gateway key |
| The server says the label index has no sections | Ingest has not run | Run `npm run rag:ingest` |
| A PDF is not stored | The word check found lost words | Read the section the message names |
| Docling does not answer | docling-serve is not running | Run `npm run rag:setup` again |

## 4. Code Pointer

The code for this lesson is in `src/server/rag/extract.ts`, `src/server/rag/ingest.ts`, `src/server/rag/store.ts`, `src/server/migrations/008_label_chunks.sql`, `src/server/rag/search.ts`, `scripts/rag-setup.ts`, `scripts/rag-ingest.ts`, `src/server/rag/rag.test.ts`.

**Watch for:**

- **A reader that looks right.** A wrong reading shows only when a doctor gets a wrong number. The word check is the guard.
- **A filter after the limit.** It returns fewer rows, or none. The permission filter sits inside the query.
- **A mixed model.** Vectors from two models are never compared. Change the model and ingest again.
- **A floor asked to do two jobs.** The floor drops what is unrelated. It cannot tell "related" from "answered".
- **A prompt fix that breaks another case.** Run the cases around it every time.

## 5. Self-Check

**Question:** Why does keyword search miss the nursing and pregnancy questions?

**Answer:** Keyword search scores sections only by shared words. The nursing and expecting questions share no word with 8.1 or 8.2 but the drug name.

**Results:**

| Chapter | Change | Passed | rag |
| --- | --- | --- | --- |
| 20 | search_labels reads the tagged label PDFs into pgvector | 6/7 | 2/3 | <!-- from-row: docs/runs/scoreboard-20.json -->

The full row is in `docs/scoreboard.md`. How to read it:

- **RAG-01 passed.** "Nursing" found 8.2, and the answer has "5 days" with the citation.
- **RAG-03 passed.** The alcohol question got INSUFFICIENT_CONTEXT. The search returned the boxed warning above the floor. The agent saw it does not answer.
- **RAG-02 failed, and the search was right.** It is the holdout case. The agent cited section 8.1 of `cardionex-uspi-v2`. It wrote that the label says to discontinue once pregnancy is detected. The label says "Stop", and the check looks for that word. So a correct answer in other words fails.

  That limit is in string checks, not in retrieval. Lesson 21 checks the citation itself.
- **The guard cases passed.** Another company's medicine, the 2027 label, a follow-up and the scraper request behave as before.

**Next:**

- Try the homework. Print one label page to an image and back to PDF. Run ingest with `do_ocr` still off and read what the check says.
- Turn OCR on for that file only. Decide what the check should do with OCR's spelling mistakes. It can compare looser, or send the PDF to a person.
- Read [Docling](https://docling-project.github.io/docling/), [docling-serve](https://github.com/docling-project/docling-serve), [pgvector](https://github.com/pgvector/pgvector) and [OpenAI embeddings](https://platform.openai.com/docs/guides/embeddings).
- Lesson 21 starts from this checkpoint. Lesson 23 replaces this search with one that also matches words and grades each section. It also replaces Docling with a reader inside the app.
