# Always-on Agentic AI Teammates

## The problem

A design studio gets bills as files, all day and all night. A person opens each one, checks it against the books and types it in. For example, a bill arrives with a new bank account. If nobody notices, the money goes to a stranger.

A chat window does not help here. It works only while a person types, and the bill arrives when nobody is typing.

## What the system does

An always-on teammate is a program that wakes when something happens and does one job. You build Mission Control, a board of three such teammates.

- **Invoice teammate:** reads each bill and checks it in plain code. A clean bill is posted to the books. A doubtful one waits for a person.
- **News teammate:** collects the morning's stories and writes short cards. Code refuses a card whose link no source gave.
- **Payments teammate:** finds the bills due and asks a person to approve one pay run. No bank money moves.

The teammates work in three real apps. LMail holds the mail, LDrive holds the files and QuirkBooks holds the books.

<!-- canvas -->
![See what runs inside the core.](../docs/images/canvas/see-what-runs-inside-the-core.svg)

Step through [See what runs inside the core](https://canvas.learnwithparam.com/case.html#teammates/21) one part at a time.
<!-- /canvas -->

## The five parts

Each teammate uses the same five parts, so a new teammate does not mean a new system.

- **Inbox:** keeps each event until the work is done.
- **Timers:** wake a teammate on a schedule or at a set time.
- **Memory:** keeps what people decided before.
- **Permissions:** decide what each action can do, and who can approve it.
- **Outbox:** holds each message until it is sent.

## Build it

The lessons and the code are in [agentic-ai-teammates](https://github.com/learnwithparam/agentic-ai-teammates). You build one part per lesson, on your own laptop first.
