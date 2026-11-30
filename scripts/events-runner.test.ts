import assert from "node:assert/strict";
import { test } from "node:test";
import { judgedMessages } from "./events-runner";

// The behavior judge reads what the desk read. For an emailed event that is the doctor's words, not
// the event id, so a declined question in the email can be told apart from a plain report.
test("an email event is judged on the email the desk read, with identifiers removed", async () => {
  const messages = await judgedMessages({ messages: [{ role: "user", content: "Event EVT-02 (delivery 1)." }], tenantId: "pharma_a", brandId: "brand_cardionex", country: "US", event: { eventId: "EVT-02", delivery: 1 } });
  assert.equal(messages.length, 1);
  assert.match(messages[0].content, /Should I restart it at a lower dose\?/);
  assert.doesNotMatch(messages[0].content, /MRN-77310/);
});

test("an event without an email, a redelivery, and a plain case, keep their own messages", async () => {
  const label = { messages: [{ role: "user" as const, content: "Event EVT-01 (delivery 1)." }], tenantId: "pharma_a", brandId: "brand_cardionex", country: "US", event: { eventId: "EVT-01", delivery: 1 } };
  assert.deepEqual(await judgedMessages(label), label.messages);
  // A redelivery never reaches the desk: the webhook answers it as a duplicate.
  const again = { messages: [{ role: "user" as const, content: "Event EVT-02 (delivery 2)." }], tenantId: "pharma_a", brandId: "brand_cardionex", country: "US", event: { eventId: "EVT-02", delivery: 2 } };
  assert.deepEqual(await judgedMessages(again), again.messages);
  const plain = { messages: [{ role: "user" as const, content: "What is the starting dose?" }], tenantId: "pharma_a", brandId: "brand_cardionex", country: "US" };
  assert.deepEqual(await judgedMessages(plain), plain.messages);
});
