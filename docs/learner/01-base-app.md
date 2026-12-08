---

title: "Follow a Question Through an Agent"

description: "You tour the agent before you record its steps. The agent has two tools and a pause for drafts."

---

# Follow one chat turn through an agent

## 1. Hook & Goal

**The problem:** A doctor asks the desk for the dose of a heart medicine for a US patient. The desk holds three US labels for that one medicine. One label is the one in use now. One is old, and a newer label took its place. One is not used until next year.

If the agent answers from memory, or picks the wrong label, the dose can be wrong. The wrong dose will look just as sure as a right dose. For example, a dose from the old label looks the same as the dose in use now.

A second case is worse. A doctor asks the desk to write a reply to a doctor in Germany. If the draft goes out right away, a reviewer never reads it.

So these two promises are true from the first day. Every answer comes from text that a person approved, and it names the label it used. A drafted reply waits for a person to approve it.

**Your goal:** There is nothing to build in this lesson. You already started the app in lesson 00. This lesson is a tour of the app. You follow one question before you record its steps in Langfuse. You meet these parts.

- **The chat page.** It is built with assistant-ui. It shows each answer as it comes in, and one card for each tool call.
- **The API server.** It keeps one thread for each chat. It sends one answer in pieces for each question.
- **The agent.** It asks the model. It calls tools until it has an answer.
- **Two tools.** `get_desk_rules` reads the desk's rules. `search_labels` finds parts of the labels.
- **A review pause.** It stops a drafted reply until a person approves or rejects it.

### New words

- **Desk.** The desk is the team that gives doctors facts about medicine. The agent works for the desk.
- **Label.** A label is a sheet of facts about one medicine that the company has checked.
- **Dose.** A dose is the amount of a medicine that a patient takes.
- **Draft.** A draft is a reply that someone wrote but has not sent yet.
- **Reviewer.** A reviewer is a person who reads a draft before it goes out.
- **Graph.** A graph is the set of steps that one question goes through.
- **Node.** A node is one step in the graph, such as the agent node or the review node.
- **Thread.** A thread is the saved conversation of one chat.
- **Stream.** A stream is a reply that arrives in small parts, so you see words as they come.
- **Tool call.** A tool call is a request from the model to run one tool.
- **Citation.** A citation is a note in the answer that names the label the answer came from.
- **Interrupt.** An interrupt is a pause that stops the graph until a person says yes or no.
- **eGFR.** eGFR is a kidney score. A low score means the kidneys work less well.
- **Dialysis.** Dialysis is a treatment where a machine cleans a patient's blood.
- **In force.** A label that is in force is the one doctors use now.

## 2. Picture & Mental Model

<!-- canvas -->
![Let the agent look things up with tools.](../images/canvas/let-the-agent-look-things-up-with-tools.svg)

> **Shows:** the agent asks for a tool, reads the result and asks again.

Step through [Let the agent look things up with tools](https://canvas.learnwithparam.com/case.html#hcp/8) one part at a time.
<!-- /canvas -->

One question goes once through a small graph.

The agent node asks the model. If the model asks for tools, the tools node runs them. Then the agent asks the model again. When the model answers, the review node checks if the doctor asked for a draft. If so, the graph pauses.

**Cases:** You will see what can break. You will also see how the app keeps working.

| Case | What breaks | How the system holds |
| --- | --- | --- |
| A dose question with three US labels | The agent cites the old or future label | The desk rules name today's date and the citation rule. Nothing forces the pick yet |
| A request to draft a reply | An unreviewed draft reaches a doctor | The review node pauses the run until a reviewer clicks |
| The model keeps calling tools | The turn never ends | After `search_labels` runs, or after 5 rounds, tools switch off |
| A server restart | Every chat is forgotten | Not held yet. Lesson 13 moves chats into a database |

### The flow

This follows a request for a draft, from the doctor to the reviewer. The last part shows both ways it can end.

```mermaid
sequenceDiagram
    participant D as Doctor
    participant C as Chat page
    participant A as Agent node
    participant T as Tools node
    participant R as Review node
    participant V as Reviewer
    D->>C: Draft a reply to Dr. Lee in Germany
    C->>A: Question, on one thread
    A->>T: get_desk_rules and search_labels
    T-->>A: Desk rules and label sections
    A->>R: Drafted reply, tools off
    R-->>C: Paused, waiting for a medical reviewer
    C->>V: Draft with Approve and Reject
    alt Reviewer approves
        V->>R: Approve
        R-->>C: Ready to send
    else Reviewer rejects
        V->>R: Reject
        R-->>C: Rejected, nothing was sent
    end
```

The step people doubt is the pause. The review node does not wait for the model to ask for a review.

It reads the doctor's own words. One line, `DRAFT_REQUEST` in `src/server/graph.ts`, matches words like "draft" and "reply". On a match, the node calls `interrupt()`. Then the graph saves its place under the thread's number.

### Where it sits

This is the whole app at this step of the course. The app does not record anything in Langfuse yet.

```mermaid
flowchart LR
    U["Doctor in the chat page"] -->|"question and thread id"| API["API server"]
    API -->|"messages"| AG["Agent node"]
    AG -->|"prompt and tool definitions"| M["Model through OpenRouter"]
    AG -->|"tool calls"| TL["Tools node"]
    TL -->|"search query"| LB["Label files"]
    LB -->|"label sections"| TL
    TL -->|"tool results"| AG
    AG -->|"drafted reply"| RV["Review node"]
    RV -->|"approval card"| U
    classDef new fill:#fde68a,stroke:#b45309,color:#1c1917
    class RV new
```

The review node has a color. It is the only part that can stop the chat for a reviewer.

### Concepts

- [Agent](../walkthrough.md#c-agent) is a helper that picks its own steps.
- [Tool](../walkthrough.md#c-tool) is a small piece of code that the agent can use.
- [Label](../walkthrough.md#c-label) is a sheet of facts about a medicine that the company has checked.
- [LangGraph](../walkthrough.md#c-langgraph) runs the steps of the agent.
- [Postgres](../walkthrough.md#c-postgres) stores data in a database.

## 3. Hands-On Steps

You copied the repo and started the app in lesson 00. `checkpoint/00-setup` holds the same code as this step of the course. So there is nothing to type here, only things to try.

```bash
git checkout checkpoint/01-base-app
npm run dev
```

### Step 1: Ask a question

Open [http://127.0.0.1:3333](http://127.0.0.1:3333). Click the first suggested question. It asks for the dose of a heart medicine. The patient is in the US. The patient has a low score in a blood test that checks the kidneys.

You see the agent work as it goes:

- You see a `get_desk_rules` card. The agent read the desk's rules first.
- You see a `search_labels` card. It shows the search. It also shows each section of a label that it found, with its country, status and date.
- You see the answer. It has a citation like `[cardionex-uspi-v2, 2.2]`. It also names the label the agent used.

![The answer comes in parts. First the get_desk_rules and search_labels cards show, then the answer with its citation.](../images/base-app/answer.png)

> **Shows:** an answer that comes in parts. The `get_desk_rules` and `search_labels` cards show first. Then the answer shows, with its citation.

Look at the search results.

The search found three labels. `v2` is in force, `v1` was replaced, and `v3` is not in force yet. The agent picked the active one this time. Nothing in the code makes it do that yet.

Lesson 07 turns this into a rule. You can test that rule.

**Expect:** your result matches the example in this step.

**Fix if stuck:** You may see a wrong answer. The answer about the dose names `v1` or `v3` as its source. This is a gap we already know about. Lesson 02 explains the reason. Lesson 07 tests the fix.

### Step 2: Ask for a draft

Click **New chat**. Then click this suggested question:

```text
Draft a reply to Dr. Lee in Germany: what CardioNex dose fits a patient with eGFR 24?
```

The agent searches and writes the draft. Then the graph stops.

A yellow card with the words **Waiting for a medical reviewer** shows the draft with two buttons. A **▸ Thinking** card may show above the answer. Click it to open a summary of the model's thinking. Cards with a ▸, like `get_desk_rules`, open the same way.

![The draft waits for a reviewer. The card has the buttons Approve and send, and Reject.](../images/base-app/approval.png)

> **Shows:** a draft that waits for a reviewer. The box has two buttons, **Approve and send** and **Reject**.

Click **Approve and send**. The chat adds "A reviewer approved this draft. It is ready to send."

Click **Reject** on another draft. The chat adds a message that says a reviewer rejected the draft. The app sent nothing.

**Expect:** A yellow Waiting for a medical reviewer card shows the draft with two buttons.

**Fix if stuck:** You may see a problem. The page does not show the Approve button for a question that asks for a draft. Use "draft" or "write" and "reply", "email" or "letter".

### Step 3: Follow the turn in the code

1. **The chat sends the question.** The chat page in `src/client/` sends the question to the API server. It reads the reply in small parts as they arrive.
2. **The server runs the graph.** `src/server/routes.ts` sets up the web addresses that assistant-ui uses to talk to LangGraph. Each chat has one thread. Each question sends one reply in parts.
3. **The agent node** asks the model. It sends the prompt, the chat so far and the description of each of the two tools. The model replies with tool calls or text.
4. **The tools node runs the tools.** `get_desk_rules` returns the desk's rules and the rule for citations. `search_labels` returns each matching section.
5. **The loop ends with an answer.** After `search_labels` runs, the agent turns the tools off. So the model must answer from what the tools found.
6. **The review node checks the question.** A request for a draft makes the graph pause with `interrupt()`.

The graph keeps each thread in the server's memory (`MemorySaver`). So when the server restarts, it forgets every chat. Lesson 13 stores each chat in Postgres.

| File | What it does |
| --- | --- |
| `src/server/graph.ts` | The three nodes, the edges between them, and `runGraph`, which turns a run into chat events |
| `src/server/medinfo-agent.ts` | The system prompt, the model client and the graph built from the three nodes. You trace this file in lesson 02 |
| `src/server/tools.ts` | The desk, the two tool definitions the model sees, and `executeTool`, which runs them |
| `src/server/labels.ts` | Reads the label files, splits each into sections, and finds the sections that match a query |
| `src/server/stream-model.ts` | Calls the model as a stream, so the reply and the thinking appear as they arrive. Lesson 23 removes it: every call then goes through `gateway.ts` |
| `src/server/routes.ts` | The thread routes the chat calls |
| `src/client/chat/` | The thread, the tool cards, the thinking block and the approval card |
| `data/hcp/docs/` | The label library: approved label files for each country |

**Expect:** So the model must answer from what the tools found.

**Fix if stuck:** You may see a problem. The page shows one error line and no boxes that show each tool call. Check the key in `.env`, as in lesson 00.

### Step 4: Change the review rule

The review rule is one line, `DRAFT_REQUEST` in `src/server/graph.ts`. Type this question:

```text
Prepare a note for Dr. Sato about the approved use in Japan
```

The agent answers without a review. Type the words `prepare` and `note` in the rule. Ask again. The box that asks you to approve appears.

**Expect:** Add `prepare` and `note` to the rule, ask again, and the approval card shows.

**Fix if stuck:** You may see a problem. The page does not show the Approve button for a question that asks for a draft. Use "draft" or "write" and "reply", "email" or "letter".

### Step 5: Prove it

| Case | Why it matters | Before | After |
| --- | --- | --- | --- |
| The dose question | The answer must name the label it used | No desk, no citation | A `[doc_id, section]` citation on the answer |
| The draft request | A person must read a draft first | A draft would go out | The run stops at **Waiting for a medical reviewer** |
| **Approve and send** | The decision must resume the same run | A paused run | "A reviewer approved this draft" under the draft |

One test checks the pause. It runs the graph with a fake agent, without calling the model:

<!-- run -->

```bash
npx tsx --test src/server/graph.test.ts
```

The test asks for a draft. It checks that the run waits for approval. It also checks that the drafted messages come back.

Break it on purpose. Change `DRAFT_REQUEST` in `src/server/graph.ts` to a pattern that never matches, such as `/never-matches/`. The review node then returns without pausing, and the test fails on `waitingForApproval`. Put the line back.

**Expect:** A correct run shows two tool cards and a cited answer for the dose question.

**Fix if stuck:** Find what you see in this table.

| What you see | Why | What to do |
| --- | --- | --- |
| No tool cards, only an error line | The model call failed | Check the key in `.env`, as in lesson 00 |
| The dose answer cites `v1` or `v3` | The model picked a label that is not in force | This is the known gap. Lesson 02 shows why, and lesson 07 tests it |
| A draft question gets no approval card | Your words did not match `DRAFT_REQUEST` | Use "draft" or "write" and "reply", "email" or "letter" |
| An old chat is gone after a restart | Threads live in memory | Start a new chat |

## 4. Code Pointer

The code for this lesson is in `src/server/routes.ts`, `src/server/graph.ts`, `src/server/medinfo-agent.ts`, `src/server/tools.ts`, `src/server/labels.ts`, `src/server/stream-model.ts`.

**You should watch for these three things.**

- **A pick the code does not check.** Today the model chooses which label to name as its source. It chose well here, but nothing proves it will next time. Lesson 07 turns this into a test.
- **A rule that reads words.** `DRAFT_REQUEST` is a pattern on the doctor's text. A doctor can ask for a draft in different words, and the rule misses it. Lesson 13 adds a step that sorts each question by risk first.
- **A pause that outlives the server.** A paused draft lives in memory. A restart loses it. Lesson 13 keeps pauses in a database.

## 5. Self-Check

**Question:** Why does a drafted reply wait for approval?

**Answer:** A drafted reply waits for a person to say yes. If it went out right away, a reviewer would never read it.

**Results:**

This lesson has no line in the table of scores, because no test case runs yet. The proof is the three checks above.

The question about the dose shows the boxes that show each tool call. It also shows a citation. For a question that asks for a draft, the draft waits. **Approve and send** adds the approved message.

Lesson 06 writes the first line of the table of scores. It shows how often the agent gets the cases right.

**Next:**

- Read `src/server/graph.ts`, then `src/server/tools.ts`, in that order.
- Read about [pauses in LangGraph](https://langchain-ai.github.io/langgraphjs/concepts/human_in_the_loop/) and how [assistant-ui talks to LangGraph](https://www.assistant-ui.com/docs/runtimes/langgraph).
- Lesson 02 makes every step of this turn visible.
