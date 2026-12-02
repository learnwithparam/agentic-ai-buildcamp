# HCP Agentic AI System

## The problem

A medicine company answers questions from doctors, nurses and pharmacists. We call them HCPs, which means healthcare professionals.

For example, a doctor asks for the heart drug dose for a US patient. There are three US versions of that label, and only one is in force. An answer from the old one reads just as sure as a right one.

A wrong answer can harm a patient. A slow answer, checked by hand, can take days. So each answer must be fast and also provable.

## What the system does

You build a medical information desk. A doctor types a question, and an agent answers it.

- **Approved text only.** The agent answers from label text and names the label it used.
- **Right reader, right text.** Code checks who is asking before the model sees anything.
- **Risk goes to a person.** A drafted reply or a side effect report waits for a reviewer.
- **Staff helpers.** One agent checks sales emails against approved claims. Another answers sales questions with SQL.
- **Proof.** Each run is recorded, and a set of test cases blocks a change that breaks one.

It all runs on your own laptop with Docker. The drug names and the doctors are made up.

<!-- canvas -->
![See how three agents run the desk today.](../docs/images/canvas/see-how-three-agents-run-the-desk-today.svg)

Step through [See how three agents run the desk today](https://canvas.learnwithparam.com/case.html#hcp/31) one part at a time.
<!-- /canvas -->

## Build it

Follow the lessons in order, starting at [lesson 00](../docs/learner/00-setup.md). Each lesson shows what breaks first, then adds one part.
