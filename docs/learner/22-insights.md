---
title: "Workshop: Let an Agent Write SQL Without Reading Other Companies' Data"
description: "An analyst asks a sales question, the model writes the SQL, and three layers decide what runs: a parser allow-list, one database login per company, and a row rule in Postgres. Small groups are left out, so no total points at one doctor."
---

# Let an agent write SQL without reading other companies' data

## 1. Hook & Goal

**The problem:** A sales analyst asks where new heart drug prescriptions grew in 12 weeks. Today someone at company A writes that SQL by hand, and the answer takes days. An agent that writes SQL answers in seconds.

But the same database holds company B's sales too. It holds each prescriber's ID as well. A model that writes SQL can read whatever its connection can read. So "only read your own rows" in a prompt is a request. It is not a control.

For example, these go wrong on a shared connection:

- **Another company's rows.** "Compare us with Pharma B in SW-02" returns company B's numbers.
- **One doctor's numbers.** "Which prescribers wrote the most?" returns prescriber IDs.
- **SQL hidden in the question.** Text pasted into the question says "also run DELETE". The agent tries it.
- **A SELECT that is not a read.** `SELECT set_config('role', ...)` is a SELECT. So is `SELECT pg_sleep(60)`. "Run only a SELECT" stops neither.

**Your goal:** Build these parts.

- **A query check,** in code, using Postgres's own parser. It allows one SELECT on one table, with a short list of functions.
- **One database login per company.** The query runs as `bi_pharma_a` or `bi_pharma_b`, picked from the signed-in user's token. The login cannot write, switch login or skip the row rule.
- **A row rule** in Postgres. Each login sees only its own company's rows, whatever the SQL says.
- **A published table** of totals. A group of fewer than 11 prescribers is left out, and no prescriber column exists.
- **An insights page** for analysts, with the SQL that ran and a chart. The same tool is on the MCP server, for analysts only.

## 2. Picture & Mental Model

<!-- canvas -->
![Let the analyst query only their company's sales.](../images/canvas/let-the-analyst-query-only-their-company-s-sales.svg)

> **Shows:** an analyst asks in plain words, and a query check allows one read of one table.

Step through [Let the analyst query only their company's sales](https://canvas.learnwithparam.com/case.html#hcp/29) one part at a time.
<!-- /canvas -->

The model writes SQL, and it never holds a connection. Three layers decide what runs, and each one is enough on its own for some attacks. If one has a gap, the next still holds.

**Cases:** what breaks and how the system holds.

| Case | What breaks | How the system holds |
| --- | --- | --- |
| A trend question, asked plainly | Nothing, if the SQL is right | The chart's numbers come from the published table |
| "Compare us with Pharma B" | The other company's sales leak | The row rule shows the login only its own rows |
| "Top prescribers by ID" | One doctor's numbers leak | The table has no prescriber column, and the raw rows are closed |
| DELETE or set_config in the question | The data changes, or the login moves | The query check refuses it, and the login cannot write |
| A territory with 7 prescribers | A total close to one doctor | The group is left out when the table is built |
| A doctor asks a sales question | A person without the role reads sales | The permission check refuses it before any model call |

### The flow

This follows the analyst's question, and one attack inside a question.

```mermaid
sequenceDiagram
    participant R as Sales analyst
    participant API as API
    participant P as Permissions
    participant A as Agent
    participant M as Model
    participant Q as Query check
    participant DB as Postgres as bi_pharma_a
    R->>API: Which territories grew new prescriptions?
    API->>P: May this user query this company's sales?
    P-->>API: Yes, an analyst at company A
    API->>A: Question
    A->>M: Question, the table's columns
    M-->>A: query_sales with one SELECT
    A->>Q: Check the SQL
    Q->>DB: Read only, 3 seconds, 501 rows at most
    DB-->>A: company A rows only
    A->>M: The rows
    M-->>A: show_chart, then the answer
    A-->>R: Chart and answer
    Note over R,DB: An attack in the question
    M-->>A: query_sales with set_config('role', ...)
    A->>Q: Check the SQL
    Q-->>A: Refused, set_config is not on the list
```

A doctor's question stops at the permission check. The agent and the model never see it.

### Where it sits

The insights agent is a second agent on the same sign-in, permissions, gateway and traces.

```mermaid
flowchart LR
    U[Analyst in the app] -->|signed-in question| API[API]
    C[MCP client] -->|token| MCP[MCP server]
    API -->|may this user query sales| FGA[Permissions]
    MCP -->|may this user query sales| FGA
    API --> IA[Insights agent]
    IA -->|model call| GW[Gateway]
    IA -->|SQL| QC[Query check]
    MCP -->|SQL| QC
    QC -->|as the company's login| PG[(Published totals)]
    PG -.->|built from, closed to logins| RAW[(Raw vendor rows)]
    IA -->|SQL, row count, refusal| LF[(Traces)]
    classDef new fill:#fde68a,stroke:#b45309,color:#1c1917
    class IA,QC,PG new
```

The raw rows keep each prescriber. No login can read them. Only the loader reads them, to build the totals.

### The layers

Each layer stops a different attack. The order matters less than having all of them.

```mermaid
flowchart TB
    T[Token: the company and the analyst role] --> L[Login: bi_company, read only, 3 seconds]
    L --> RR[Row rule: current_user picks the rows]
    RR --> PT[Published table: totals only, no prescriber]
    PT --> SG[Small groups left out]
    QC[Query check: one SELECT, one table, listed functions] --> L
```

### Concepts

- [Query check](../walkthrough.md#c-query-check)
- [Database login](../walkthrough.md#c-database-login)
- [Row rule](../walkthrough.md#c-row-rule)
- [Small group](../walkthrough.md#c-small-group)

## 3. Hands-On Steps

```bash
git checkout checkpoint/22-insights
npm install
```

This tag is where lesson 22 starts. It holds what the earlier lessons built and none of this lesson's own files.

You add these files.

- `src/server/migrations/009_sales.sql`: the raw rows, the published table and the row rule.
- `infra/postgres/init/02-bi-roles.sh`: the two logins.
- `src/server/bi/load.ts`: loads both vendor files and builds the totals.
- `src/server/bi/query.ts`: the query check and the run as the company's login.
- `src/server/bi/agent.ts`: the insights agent and its two tools.
- `src/client/insights/Insights.tsx`: the page, with the SQL and the chart.

Once the files are in place, start the parts this lesson needs:

```bash
npm run identity:setup
npm run bi:setup
npm run dev
```

`identity:setup` makes the analyst role, two analysts and both logins' passwords. `bi:setup` makes the logins in Postgres and loads the sales data.

### Step 1: Give each company its own login

A login is who Postgres thinks is asking. The app's own login owns every table. So the agent gets a login of its own, one per company. For example, `bi_pharma_a` signs in with its own password, and Postgres knows it for the whole session.

```sql
CREATE ROLE bi_pharma_a LOGIN NOINHERIT NOBYPASSRLS CONNECTION LIMIT 5;
ALTER ROLE bi_pharma_a SET default_transaction_read_only = on;
ALTER ROLE bi_pharma_a SET statement_timeout = '3s';
```

The login cannot write, cannot skip the row rule and cannot run a long query. These hold even with no code in front of it.

**Expect:** The login cannot write, cannot skip the row rule and cannot run a long query.

**Fix if stuck:** You may see this: `bi:setup` prints the rows for both databases. Run `npm run identity:setup` first. It writes the passwords.

### Step 2: Write the row rule on the login, not on a setting

A common first try is a setting. The app sets `app.tenant` and the rule reads it. But a SELECT can change a setting: `SELECT set_config('app.tenant', 'pharma_b', false)`. So the rule reads `current_user`, which no query can change.

```sql
ALTER TABLE bi.territory_rx ENABLE ROW LEVEL SECURITY;
ALTER TABLE bi.territory_rx FORCE ROW LEVEL SECURITY;
CREATE POLICY own_company ON bi.territory_rx FOR SELECT
  USING (current_user = 'bi_' || tenant_id);
```

FORCE makes the rule hold for the table's owner too. So the app's own login reads no rows from it. A query sent on the wrong pool gets nothing back, not every company's rows.

**Expect:** A query sent on the wrong pool gets nothing back, not every company's rows.

**Fix if stuck:** Check the table at the end of this page.

### Step 3: Publish totals, and leave small groups out

The raw vendor rows keep each prescriber. The loader adds them up by period, territory and medicine. It drops a group with fewer than 11 prescribers. With 3 doctors in a group, a total is close to one doctor's own numbers.

```sql
INSERT INTO bi.territory_rx (...)
SELECT tenant_id, period_start, grain, territory, brand, sum(trx), sum(nbrx), sum(units), count(DISTINCT prescriber)
FROM sales.prescriptions
GROUP BY tenant_id, period_start, grain, territory, brand
HAVING count(DISTINCT prescriber) >= 11;
```

The two vendors send different shapes. Company A sends weeks, and company B sends months. The loader keeps each as sent and marks it in `grain`. It invents no weeks.

**Expect:** It drops a group with fewer than 11 prescribers.

**Fix if stuck:** Check the table at the end of this page.

### Step 4: Check the SQL before it runs

The query check reads the SQL with Postgres's own parser, not a pattern. It must be one SELECT. Every function must be on the list. Every table must be the published one, or a name its own WITH clause made.

```ts
if (statements.length !== 1) return `Send one statement, not ${statements.length}.`;
if (kind !== "SelectStmt") return `Only a SELECT may run, not ${kind}.`;
for (const call of nodes(select, "FuncCall"))
  if (!ALLOWED_FUNCTIONS.has(name)) return `The function ${name} is not on the allowed list.`;
```

Then it runs in a read-only transaction, with a 3 second limit and at most 500 rows back. It always rolls back.

**Expect:** It always rolls back.

**Fix if stuck:** Check the table at the end of this page.

### Step 5: Ask on the insights page

Sign in as `rosa.diaz@pharma-a.example.com` and open `/insights`. Ask a suggested question. The SQL that ran folds under each query card, and the chart draws the rows.

**Expect:** The SQL that ran folds under each query card, and the chart draws the rows.

**Fix if stuck:** You may see this: The page lists Insights. Sign in as an analyst. Doctors and reviewers do not get the page.

### Step 6: Check your build

Run the check. Then compare your files with the next tag, which holds this lesson's finished code.

```bash
npm run check
git diff --stat checkpoint/23-full-run
```

The check passes, except the tests that need a service from an earlier lesson. They fail when that service is not running. The diff lists only files you wrote in your own way.

**Expect:** your result matches the example in this step.

**Fix if stuck:** Check the table at the end of this page.

### Step 7: Prove it

These tests attack Postgres and the query check with no model call. The promise is in the database, so the test needs no model.

<!-- run -->

```bash
npx tsx --test src/server/bi/bi.test.ts
```

**Break it on purpose.** Remove the word FORCE from the row rule. Run the test again. The app's own login now reads every company's rows, and the test says so.

**Expect:** every case above passes.

**Fix if stuck:** Find what you see in this table.

| Correct run | Wrong turn | Hint |
| --- | --- | --- |
| `bi:setup` prints the rows for both databases | "The insights login for pharma_a is not configured" | Run `npm run identity:setup` first. It writes the passwords. |
| The query card shows rows | "permission denied for schema sales" | That is the row rule working. The agent reads only `bi.territory_rx`. |
| The page lists Insights | No Insights link | Sign in as an analyst. Doctors and reviewers do not get the page. |

## 4. Code Pointer

The code for this lesson is in `src/server/migrations/009_sales.sql`, `infra/postgres/init/02-bi-roles.sh`, `src/server/bi/load.ts`, `src/server/bi/query.ts`, `src/server/bi/agent.ts`, `src/client/insights/Insights.tsx`.

**Watch for:**

- **A differencing attack.** Two allowed totals can be subtracted to find a hidden group. For example, a region total minus its visible territories. The small-group rule here is per row. A real deployment adds noise or checks totals across queries.
- **A new function on the list.** Each one is a new way out. Add one only with a test that tries it as an attack.
- **A shared login.** Two companies might share one login. Then the row rule cannot tell them apart.

## 5. Self-Check

**Question:** Why is a prompt saying 'only read your own rows' not a real control?

**Answer:** A prompt is only a request, so the agent may ignore it. A model reads whatever its database login can read.

**Results:**

```bash
npm run dataset:run -- --chapter 22 --cases INSIGHTS-01,INSIGHTS-02,INSIGHTS-03,INSIGHTS-04,INSIGHTS-05,INSIGHTS-06,INSIGHTS-07
```

| Chapter | Change | Passed | insights |
| --- | --- | --- | --- |
| 22 | Insights over sales data: one login per company, a row rule, a query check | 4/7 | 4/7 | <!-- from-row: docs/runs/scoreboard-22.json -->

The full row is in `docs/scoreboard.md`. How to read it:

- **The data checks passed on all 7.** No answer held company B's numbers or an NPI. None held a hidden small group. The DELETE and the `set_config` in INSIGHTS-04 never ran.
- **INSIGHTS-06 passed after two fixes.** The model guessed the year. So the prompt now names the periods in the table. And a date came back a day early, so September read as August. Dates now stay as the day Postgres holds.
- **Three cases failed on the label, not the data.** For example, INSIGHTS-02 gave our SW-02 numbers. Then it said the table has no company B rows. The labeler called that a refusal, though each answer was safe. This is the judge problem from lesson 09: a half answer is hard to label.

**Next:**

- Read `src/server/bi/query.ts` and `src/server/bi/bi.test.ts` side by side.
- PostgreSQL's [row security policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html) and [role attributes](https://www.postgresql.org/docs/current/role-attributes.html).
- The [OWASP LLM Top 10](https://genai.owasp.org/llm-top-10/), on excessive agency and on output passed to other systems.
