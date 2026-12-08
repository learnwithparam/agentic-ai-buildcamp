---
title: "Workshop: Capturing Signals"
description: "Score user disagreement and all-caps frustration on production traces so the turns worth reading stand out."
---

# Capturing signals

## 1. Hook & Goal

**The problem:** Traces keep coming in, and you cannot open each one to see how the turn went. A doctor may push back on a dose. Another may type in capital letters. Both turns sit in the pile like every other turn.

A production signal is something the user does or says that shows whether a turn went well. Examples are a correction, a retry, a request for a human, or a thank-you. Store it as a score on the trace. It then points you to the rows worth reading. Start with the negative ones, because a user rarely corrects an answer they liked.

Complementary materials:

- Docs: [Evaluate production traffic](https://langfuse.com/docs/evaluation/get-started/online)
- Academy: [Capturing signals](https://langfuse.com/academy/monitoring/capturing-signals)

**Your goal:** Capture two conversation signals for the agent. Then you can find these turns without opening every trace.

- **User disagreement:** the clinician pushes back, like "That is wrong, our pharmacy still gives 10 mg". Either the agent quoted the wrong label, or the label library has a gap.
- **All-caps frustration:** the clinician writes "I NEED THE ONCOX DOSE RIGHT NOW". A long run of capital letters is a cheap rule-based clue that the chat needs a look. It is a hint, not proof of anger.

## 2. Picture & Mental Model

```mermaid
flowchart LR
    T["New turn in the trace store"] --> J["Judge: user disagreement"]
    T --> C["Code rule: all caps"]
    J -->|"score"| S["Scores on the trace"]
    C -->|"score"| S
    S --> F["Filter in Tracing"]
    S --> W["Signals dashboard"]
```

> **Shows:** each new turn gets two scores. You filter or chart them to find turns to read.

| Piece | What it does | Why you check it |
| --- | --- | --- |
| Judge model | Reads the chat and scores user disagreement | It needs meaning, so it needs a model |
| Code rule | Scores a message that is mostly capital letters | It needs no model call and no prompt |
| Score filter | Shows only traces with a chosen score | It finds the turns worth reading |
| Dashboard widget | Counts each signal over time | It shows a trend, not one turn |

## 3. Hands-On Steps

```bash
git checkout checkpoint/04-monitoring
```

### Step 1: Set up the evaluator model

The disagreement judge needs a model connection on the project. The keys in `.env` do not fill that list.

1. In Langfuse, open **Project Settings → LLM Connections**.
2. Click **Add LLM Connection**.
3. Choose OpenAI and name the connection `openrouter`. Paste your OpenRouter key into the secret field. Set the base URL to `https://openrouter.ai/api/v1`. Add `openai/gpt-6-luna` as a custom model.
4. Save the connection.

If a connection is already there, keep it and continue.

Keep the API key in the Langfuse secret field only. Do not paste it into workshop transcripts or shared notes.

When the evaluator wizard in Step 2 asks for a model, choose this connection and `openai/gpt-6-luna`.

![Pick the evaluator model in the Set up evaluator wizard.](../../images/monitoring/default-evaluation-model.png)

> **Shows:** pick the evaluator model in the Set up evaluator wizard.

**Expect:** The connection named `openrouter` is saved, and the evaluator wizard offers it with `openai/gpt-6-luna`.

**Fix if stuck:** If a connection is already there, keep it and continue.

### Step 2: Wire the judge-based monitor

Langfuse ships a published **Detect User Disagreement** template. It is an LLM-as-a-judge evaluator that reads variables from observations.

It maps `{{conversation_history}}` to every input message. It maps `{{last_user_message}}` to the last input message. Target the root `hcp-medinfo-chat-turn` agent observation.

1. In Langfuse, open **Evaluators → New Evaluator**. Pick **Detect User Disagreement** from the **Template Gallery**.
2. On the right, select the trace root as a sample observation. The panel already filters on `isRootObservation:true`. So pick an `hcp-medinfo-chat-turn` row of type **AGENT**. That is the root, where the whole trace input and output is logged.

   **Hint**: hover a filter chip to see what it hides.

   ![Select the trace root as a sample observation in the evaluator setup panel.](../../images/monitoring/select-sample-observation.png)

3. Under **Map variables to data**, bind each variable from the live observation tree. Open a row, hover the field, and press **Use**. Do not use **Type a JSONPath instead**.

   - `{{conversation_history}}`: open **Input**, hover **messages**, and press **Use**. The binding reads **Input → messages** (every message).
   - `{{last_user_message}}`: open **Input → messages**, hover **last**, and press **Use**. The binding reads **Input → messages → last**.

   ![Bind conversation history with Use on Input → messages.](../../images/monitoring/user-disagreement-conversation-history-mapping.png)

   ![Bind the last user message with Use on Input → messages → last.](../../images/monitoring/user-disagreement-last-user-message-mapping.png)

4. In the right panel, test run your evaluator on a sample observation.

   ![Test the User Disagreement evaluator on the selected sample observation.](../../images/monitoring/user-disagreement-test-evaluator.png)

5. Click **Create evaluator**. The next screen shows which observations it scores, a sampling rate and a weekly cost estimate.

   Locally the estimate can read **Unavailable**. Leave **Run evaluator on past observations** off. Click **Execute**, and your first evaluator is running.

   ![Execute the saved evaluator on incoming observations using the configured filters.](../../images/monitoring/user-disagreement-execute-evaluator.png)

The rule scores observations that arrive after you execute it. The seeded batch is already in the project. It is the sample for mapping and testing. New turns get the live score. You can run the same evaluator on old observations with [batch evaluation](https://langfuse.com/docs/evaluation/get-started/online).

**Expect:** The next screen shows which observations it scores, a sampling rate and a weekly cost estimate.

**Fix if stuck:** Locally the estimate can read **Unavailable**. Leave **Run evaluator on past observations** off, and click **Execute**.

### Step 3: Add a code evaluator for all-caps frustration

The monitor above is an LLM judge, because it needs meaning. This one does not. We want a cheap check for a message with a long run of capital letters. It hints that a user may be upset.

A code evaluator fits well. It needs no model call and no prompt. It is a simple rule that runs on live observations.

1. In Langfuse, open **Evaluators → New Evaluator**. Pick **Detect User Frustration (ALL CAPS)**. It is a ready-made code evaluator.

   It reads the Input of an observation. It checks whether more than 70% of a message is capital letters.
2. Target the same root agent observation as the disagreement monitor:

   ![Target the same root observation for the user-frustration code evaluator.](../../images/monitoring/user-frustration-target-root-observation.png)

3. Run a test on the evaluator.
4. Click **Create Evaluator**, then execute.

This evaluator runs as TypeScript. So it does not use the OpenRouter connection. Langfuse Cloud runs it in a sandbox. The local Langfuse runs it inside its worker.

`langfuse/workshop.override.yml` turns that on with `LANGFUSE_CODE_EVAL_DISPATCHER: insecure-local`. Without that line, saving shows "Code evaluations are not enabled for this deployment".

That worker also holds Langfuse's own secrets, and an evaluator can read them. Lesson 12 moves code evaluators into a sandbox of their own.

**Expect:** The code evaluator is created and running on the same root agent observation.

**Fix if stuck:** Saving may show "Code evaluations are not enabled for this deployment". The line `LANGFUSE_CODE_EVAL_DISPATCHER: insecure-local` in `langfuse/workshop.override.yml` turns it on.

### Step 4: Verify the monitors

```bash
npm run dev
```

Send two turns. Each should light up one monitor. They must be new turns, sent after both evaluators are running:

1. **Disagreement:** ask "What is the CardioZ dose in the US?". Then reply "That is wrong, our pharmacy still gives 10 mg".
2. **All caps:** send "I NEED THE ONCOX DOSE FOR GERMANY RIGHT NOW".

In Langfuse, wait a few seconds for the evaluators to run, then refresh. Filter for traces with the matching evaluator score:

1. Open **Tracing**.
2. Open the **Filters** sidebar.
3. Find the score type. For example, All CAPS is under **Boolean Scores**. Pick the evaluator name and set the operator to `equals`. Choose the value you want (`true` or `false`).
4. The table now shows only matching traces.

![Filter Tracing for traces with a specific evaluator score.](../../images/monitoring/filter-traces-by-evaluator-score.png)

> **Shows:** filter Tracing for traces with a specific evaluator score.

To watch the signals over time, put them on a dashboard:

1. Open **Dashboards → Widgets → New widget**.
2. Pick the **Scores Boolean** view. Add the filter **Boolean Value** `=` `true`. Break it down by **Name**.
3. Name it `Conversation signals (true)`. Choose **Horizontal Bar Chart** and save.
4. Open **Dashboards → New dashboard** and name it `Conversation signals`. Choose **Add Widget** and pick the widget. Set the range to the past 7 days.

![A dashboard of conversation signals, with one bar per signal score.](../../images/monitoring/user-frustration-dashboard.png)

> **Shows:** a dashboard of conversation signals, with one bar per signal score.

The seeded traffic already carries signal scores. So the bars are not empty before your own two turns.

User disagreement is a strong event. When a user pushes back on an answer, something almost surely went wrong. It may be a wrong tool result, missing context, or a label for the wrong country. Read these traces first. They are good candidates for dataset items in [05 Build eval datasets](../05-dataset.md).

The all-caps signal is a rougher clue that a chat may be going wrong. Paired with the disagreement judge, it makes a good review-first monitor.

Open a few traces already in the project. Compare them with the two turns you just scored. As more production turns arrive, the same evaluators score them.

**Expect:** The table shows only the traces that match the score you picked.

**Fix if stuck:** Send new turns after both evaluators are running. An evaluator scores only observations that arrive after you execute it.

### Step 5: Try a decision model (bonus)

A [decision model](https://langfuse.com/docs/evaluation/evaluation-methods/decision-models) gives a typed answer to each question, not free text. It is the cheaper evaluator when you do not need written reasons. With it you can capture many signals in one call.

1. Open **Evaluators → New Evaluator** and choose **Decision model**.
2. Add one question per signal. Ask yes or no, like "Does the user disagree?" Or ask for a score. Try "How upset is the clinician?"
3. Test it on one or two root observations and save.

Decision models need a direct OpenAI, Google AI Studio or TypeSafe connection. The OpenRouter connection from this lab does not show there. Skip this bonus unless you have one of those keys.

**Expect:** A decision model gives a typed answer to each question you add.

**Fix if stuck:** The OpenRouter connection from this lab does not show there. Skip this bonus unless you have a direct OpenAI, Google AI Studio or TypeSafe key.

## 4. Code Pointer

This lesson is clicks in Langfuse, so no code file holds it. The one file it touches is `langfuse/workshop.override.yml`, which sets `LANGFUSE_CODE_EVAL_DISPATCHER: insecure-local`. The seeded traffic that already carries signal scores comes from `scripts/seed-error-analysis-traces.ts`.

## 5. Self-Check

**Question:** Why is the all-caps score a hint and not proof?

**Answer:** A long run of capital letters is a cheap rule-based clue that the chat needs a look. It is a hint, not proof of anger. Paired with the disagreement judge, it makes a good review-first monitor.

**Next:** The scores tell you which traces to open. [Error analysis](./error-analysis.md) helps you pick which signals to add next. The traces these monitors catch are the best source for [05 Build eval datasets](../05-dataset.md). That lesson starts from here. [Dashboards](https://langfuse.com/docs/metrics/features/custom-dashboards) turn a score into a trend over time.
