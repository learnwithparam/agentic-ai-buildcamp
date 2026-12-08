---

title: "Run the Full Course on Your Laptop"

description: "You run the whole course on your laptop. Nothing leaves your machine."

---

# Run the whole course on your own laptop

## 1. Hook & Goal

**The problem:** You copy the workshop code and run `npm install`. It prints no error. Later, `npm run dev` cannot start the server that shows the web page.

The cause is the Node version.

The course needs Node.js `>=22.18.0`. On an older Node, npm skips one file that the server needs. It does this without a warning. So the failure shows up one step too late. It looks like a bug in the course.

Two more things go wrong in the first hour. For example, a learner pastes a real key into a shared chat. Another learner has a key from a different project in their terminal. The course uses that key by mistake.

Every later lesson builds on this one. So we start with a check that proves your laptop, your keys and your ports work.

**Your goal:** You leave with these parts running on your laptop.

- **A local stack.** It is all the services on your own machine. Langfuse saves a record of each step. It runs in Docker from files in `langfuse/`. You need no cloud account.
- **One `.env` file.** You have one file that holds your keys. The app reads it and nothing else.
- **A model key.** You get it from OpenRouter. OpenRouter sends the app's requests to the model.
- **Two helpers.** One is a Langfuse tool where you type commands. The other is a Langfuse skill. Later lessons use them through a helper that writes code for you.
- **A running chat app.** You run it on port 3333. It answers questions about medicine.

### New words

- **Checkpoint.** A checkpoint is a saved copy of the course code at one step.
- **Local stack.** A local stack is the set of tools that runs on your own laptop.
- **Trace.** A trace is a saved record of each step the app took to answer one question.
- **Terminal.** The terminal is the window where you type commands.
- **Docker.** Docker is a tool that runs a program in a sealed box on your laptop.
- **Key.** A key is a secret text that proves the app may use a service.
- **Skill.** A skill is a set of notes. The notes show your helper how to use one tool.
- **OpenAI library.** The OpenAI library is code that sends a question to a model. It brings back the answer.
- **CLI.** A CLI is a tool where you type commands in the terminal.

## 2. Picture & Mental Model

<!-- canvas -->
![Start the whole desk on your laptop.](../images/canvas/start-the-whole-desk-on-your-laptop.svg)

> **Shows:** This is how the check starts on your laptop. It starts the services and gives the app its keys. Then it sends one question to the model and gets a reply.

Step through [Start the whole desk on your laptop](https://canvas.learnwithparam.com/case.html#hcp/7) one part at a time.
<!-- /canvas -->

Everything runs on your laptop.

The chat page talks to a small server. The server runs the agent. The agent asks a model for help through OpenRouter.

Langfuse starts in Docker now. The app does not send Langfuse any data yet. You connect the app and Langfuse in lesson 02.

**Cases:** You will see what can break. You will also see how the app keeps working.

| Case | What breaks | How the system holds |
| --- | --- | --- |
| Node is too old | `npm install` looks fine, then the page server fails | This page names the version, and `npm run check` fails if it drifts from `package.json` |
| A key from another project is in your shell | The app calls the wrong account | The app always loads this repo's `.env`, and `.env` wins |
| A real key lands in shared notes | The key leaks | Keys live only in `.env`, which git ignores |
| You skip a start check | You find a broken port in lesson 02 | The checkpoint holds the same app as lesson 01, so you test it now |

### The flow

This follows the first suggested question in the chat. The second path shows a bad model key.

```mermaid
sequenceDiagram
    participant L as Learner
    participant C as Chat page
    participant S as API server
    participant M as Model
    participant T as Tools
    L->>C: Click the first suggested question
    C->>S: Post the question
    S->>M: System prompt, question, two tool definitions
    M-->>S: Call get_desk_rules and search_labels
    S->>T: Run both tools
    T-->>S: Desk rules and label sections
    alt Key works
        S->>M: Answer from these sections
        M-->>C: Streamed answer with a citation
    else Key is wrong
        M-->>S: Call fails
        S-->>C: The agent could not finish this answer
    end
```

The server notices when a request to the model fails. It sends one short message. The chat shows the short message, not the long message that says what went wrong. So a wrong key shows up as a plain line in the chat. Check `.env` first when you see it.

### Where it sits

At this step the app runs by itself. Langfuse is running, but no app sends it any data yet.

```mermaid
flowchart LR
    U["Learner in the browser"] -->|"question"| API["API server"]
    API -->|"thread and question"| AG["Agent"]
    AG -->|"prompt and tool definitions"| GW["OpenRouter"]
    AG -->|"search query"| LB["Label files"]
    LB -->|"label sections"| AG
    ENV[".env keys"] -->|"model key"| API
    LF[("Langfuse in Docker")]
    ENV -.->|"Langfuse keys, not used yet"| LF
    classDef new fill:#fde68a,stroke:#b45309,color:#1c1917
    class LF new
```

### Concepts

- [Checkpoint](../walkthrough.md#c-checkpoint) is a saved copy of the course code at one step.
- [Local stack](../walkthrough.md#c-local-stack) is the set of tools that runs on your own laptop.

## 3. Hands-On Steps

Copy the workshop code. Go into its folder. Then switch to the setup checkpoint. A checkpoint is a saved copy of the code at one step. You can jump to any lesson by switching to its checkpoint.

```bash
git clone https://github.com/learnwithparam/agentic-ai-buildcamp.git
cd agentic-ai-buildcamp
git checkout checkpoint/00-setup
```

This checkpoint holds the same app as `checkpoint/01-base-app`, and it does not save traces. Use it to check that your keys, your install and your ports work. You have set the Langfuse keys now. You start saving traces in lesson 02.

You need three things before Step 1:

- **Node.js `>=22.18.0`.** Check with `node -v`. If your version is lower than `22.18.0`, install a newer one first. Use `nvm`, `asdf`, `fnm` or `volta`. If you update Node after `npm install`, run `npm ci` again. Then npm downloads the file it did not get before.
- **Docker.** You need Docker Desktop, or another Docker program. Keep about 6 GB of memory free.
- **An OpenRouter key.** The app uses the OpenAI library. You set the library to send its requests to OpenRouter. The model is `openai/gpt-6-luna`.

### Step 1: Start the local stack and get the keys

1. **Langfuse.** Start Langfuse on your laptop.

   ```bash
   docker compose -f langfuse/docker-compose.yml -f langfuse/workshop.override.yml up -d
   ```

   The first start takes a few minutes, because Docker must download files. Then open [http://localhost:5174](http://localhost:5174) and sign in as `learner@workshop.local` with the password `workshop-password`.

   A file in the repo sets things up. That file makes a login for you and a project named `HCP MedInfo`. It also makes two keys, `pk-lf-workshop` and `sk-lf-workshop`. There is nothing to click.
2. **OpenRouter.** Go to [openrouter.ai](https://openrouter.ai). Open Keys. Create a new key.

   Copy the key that starts with `sk-or-`. You paste it into `.env` in Step 3.

**Expect:** Then open [http://localhost:5174](http://localhost:5174) and sign in as `learner@workshop.local` with the password `workshop-password`.

**Fix if stuck:** You may see this: Port 5174 does not open. Start Docker, then run that same command again.

### Step 2: Install the two helpers

Later lessons use Langfuse through an AI helper that writes code. That helper needs the `langfuse` skill. It also needs the Langfuse CLI, a tool you type commands into.

Paste this into your AI helper to install both:

> "Please install the `langfuse` skill from `https://github.com/langfuse/skills/tree/main/skills/langfuse`. Then install the Langfuse CLI with `npm install -g langfuse-cli`."

Want to install both yourself? Run these commands:

```bash
npm install -g langfuse-cli
npx skills add langfuse/skills --skill "langfuse"
```

**Expect:** your result matches the example in this step.

**Fix if stuck:** Check the table at the end of this page.

### Step 3: Configure `.env`

```bash
cp .env.example .env
```

Fill in your OpenRouter key:

```bash
OPENAI_API_KEY=sk-or-...
```

The other settings already connect to OpenRouter and to Langfuse on your laptop:

```bash
OPENAI_BASE_URL=https://openrouter.ai/api/v1
OPENAI_MODEL=openai/gpt-6-luna
LANGFUSE_PUBLIC_KEY=pk-lf-workshop
LANGFUSE_SECRET_KEY=sk-lf-workshop
LANGFUSE_BASE_URL=http://localhost:5174
```

Leave the rest of the starting settings as they are.

The server and the helper programs always read the `.env` file in this project. Say you set `LANGFUSE_*`, `OPENAI_*` or `DATASET_NAME` in your terminal for another project. Those values do not replace this file. To change the setup, edit `.env`.

Keep these values in your local `.env` only. Do not paste real keys where others can see them. Other people can see notes, saved chats, screenshots and chat messages.

**Expect:** your result matches the example in this step.

**Fix if stuck:** You may see this: The tool reads your terminal setting, not `.env`. Edit `.env`, not your terminal.

### Step 4: Install and run

```bash
npm install
npm run dev
```

Leave `npm run dev` running while you edit. When you change the code that the browser shows, the page reloads. When you change the server code or the `.env` file, the app restarts by itself.

Open [http://127.0.0.1:3333](http://127.0.0.1:3333) to see the chat.

**Expect:** Open [http://127.0.0.1:3333](http://127.0.0.1:3333) to see the chat.

**Fix if stuck:** You may see this error: `npm run dev` did not start. Install a newer Node. Then run `npm ci`.

### Step 5: Confirm what you see

You should see the **HCP Medical Information Agent** chat. It shows these parts:

- You see the agent's name and the company it helps. The company is `pharma_a`, the medicine is `CardioNex`, and the countries are US, DE and JP.
- You see a title that says **Ask about CardioNex**.
- You see three suggested questions below that title.
- You see the message box at the bottom.

![The chat app for doctors, with the team labels, the title and three suggested questions.](../images/sample_app.png)

> **Shows:** the chat app for doctors. The chat app has a label for each team, a title and three suggested questions.

**Expect:** You should see the HCP Medical Information Agent chat:

**Fix if stuck:** Check the table at the end of this page.

### Step 6: Prove it

| Case | Why it matters | Before | After |
| --- | --- | --- | --- |
| The page loads | The server started, so Node is new enough | `npm run dev` could fail late | The heading **Ask about CardioNex** shows |
| The first suggested question | The model key, the tools and the stream all work | Nothing is checked | Two tool boxes show, then an answer that ends with the label it used |
| Langfuse is up | Lesson 02 needs it | Not started | You sign in at port 5174 |

Two checks make sure this rule works in code. `scripts/check-repo.ts` fails when this page names a different version of Node than `package.json`. `npm run check` runs it with the rest.

```bash
npm run check
```

Break it on purpose. Change `>=22.18.0` to another number on this page. Then run `npm run check`. The check says this page has the problem.

**Expect:** A correct run has the chat on port 3333 and Langfuse on port 5174.

**Fix if stuck:** Find what you see in this table.

| What you see | Why | What to do |
| --- | --- | --- |
| `npm run dev` cannot start the server | Node is older than `>=22.18.0`, and npm skipped a file | Upgrade Node, then run `npm ci` |
| The chat shows "The agent could not finish this answer" | The model call failed, often a wrong or empty key | Check `OPENAI_API_KEY` in `.env`, and restart `npm run dev` |
| Port 5174 does not open | Docker is not running, or the first start is still going | Start Docker, then run `docker compose ... up -d` again |
| Your terminal key seems to win | It does not, `.env` wins | Edit `.env`, not your terminal |

## 4. Code Pointer

The code for this lesson is in `src/`.

**You should watch for these three things.**

- **A silent install.** A tool that skips a file without a warning fails later, far from the cause. Our rule is that this page says which version to use. A test checks it against `package.json`.
- **Keys in the wrong place.** A key in a saved chat or a screenshot is a leaked key. Our rule is that `.env` is the only file the app reads. Git ignores that file.
- **A cloud stack.** An online account run by someone else would stop you from working offline. Our rule is that every service runs in Docker on your machine.

## 5. Self-Check

**Question:** Why does npm install print no error but the course still fails?

**Answer:** The Node version is too old. npm skips one file that the server needs, without a warning. The course needs Node.js >=22.18.0.

**Results:**

This lesson has no line that shows the results, because no test case runs yet. The proof is what you see. The chat loads. The first question shows two boxes, one for each tool the agent calls. The answer points to the file it read.

The first line that shows the results comes in lesson 06. That line scores the agent on the cases in the list of test cases.

**Next:**

- Read lesson 01 quickly to see one question and answer in the chat. Then switch to `checkpoint/02-tracing` for the first code changes.
- Read `langfuse/workshop.override.yml` to see what the file that sets things up makes for you.
- Read `src/server/env.ts` to see every setting the app reads.
