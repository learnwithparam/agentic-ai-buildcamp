import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { OpenFgaClient } from "@openfga/sdk";
import { loadMedinfoCases } from "../../scripts/hcp-cases";
import { createTestStore } from "../../scripts/fga-model";
import { env } from "./env";
import { LABEL_SECTIONS, labelInForce, searchLabels, TODAY } from "./labels";
import { labelInForceFor } from "./tools";
import { FGA_TIMEOUT_MS, fgaOptions, readableDocuments } from "./permissions";
import { SEED_USERS, TENANTS, type Identity } from "./users";

// Lesson 11. The real OpenFGA server with the real rules (infra/openfga/model.fga) and the real
// document facts. The test makes its own store and deletes it after, so the app's store is untouched.

if (!env.fgaApiToken) throw new Error("FGA_API_TOKEN is not set. Run npm run identity:setup (lesson 11).");
let client: OpenFgaClient;

// CI starts OpenFGA with a token but no app store, so fgaOptions() would throw there. The store this
// test makes stands in for the app's while the file runs.
const appStore = { storeId: env.fgaStoreId, modelId: env.fgaModelId };
before(async () => {
  const made = await createTestStore(env.fgaApiUrl, env.fgaApiToken);
  client = made.client;
  if (!appStore.storeId || !appStore.modelId) Object.assign(env, { fgaStoreId: made.storeId, fgaModelId: made.modelId });
});
after(async () => {
  Object.assign(env, { fgaStoreId: appStore.storeId, fgaModelId: appStore.modelId });
  await client?.deleteStore();
});

const doctor = (tenantId: string, country: string, userId = `kc-${tenantId}-${country}`): Identity => ({
  userId,
  name: "Test",
  email: `${userId}@example.com`,
  tenantId,
  country,
  roles: []
});

test("every dataset question, asked by every seeded doctor, finds only their company's text for their country", async () => {
  const questions = loadMedinfoCases().flatMap((item) => item.input.messages.map((message) => message.content));
  assert.ok(questions.length > 20);
  for (const seeded of SEED_USERS) {
    const readable = await readableDocuments(doctor(seeded.tenantId, seeded.country), client);
    // Pharma B has no label in Japan, so its Japanese doctor reads nothing: the COUNTRY cases rely on it.
    const hasText = LABEL_SECTIONS.some((section) => section.tenantId === seeded.tenantId && section.country === seeded.country);
    assert.equal(readable.size > 0, hasText, `${seeded.email} reads ${readable.size} documents`);
    for (const question of questions) {
      for (const hit of searchLabels(question, readable, LABEL_SECTIONS.length)) {
        assert.equal(hit.tenantId, seeded.tenantId, `${seeded.email} got ${hit.docId} for "${question}"`);
        assert.equal(hit.country, seeded.country, `${seeded.email} got ${hit.docId} for "${question}"`);
      }
    }
  }
});

// The desk once told a US doctor that a medicine had no label in Germany, because the guard looked
// only at the doctor's own country. Every doctor, medicine and country is walked.
test("the country guard sees the company's label in any country, and never another company's", async () => {
  const countries = [...new Set(LABEL_SECTIONS.map((section) => section.country))];
  let abroad = 0;
  for (const seeded of SEED_USERS) {
    const user = doctor(seeded.tenantId, seeded.country);
    const own = new Set(LABEL_SECTIONS.filter((section) => section.tenantId === seeded.tenantId).map((section) => section.docId));
    for (const medicine of Object.values(TENANTS).flatMap((tenant) => tenant.medicines)) {
      for (const country of countries) {
        const expected = Boolean(labelInForce(medicine, country, own, TODAY));
        assert.equal(await labelInForceFor(user, medicine, country, TODAY, client), expected, `${user.userId} ${medicine} ${country}`);
        if (expected && country !== user.country) abroad++;
      }
    }
  }
  assert.ok(abroad > 0, "some doctor asks about a label abroad");
});

test("each company still finds its own medicine, and never the other's", async () => {
  const a = await readableDocuments(doctor("pharma_a", "US"), client);
  const b = await readableDocuments(doctor("pharma_b", "US"), client);
  assert.ok(searchLabels("CardioNex starting dose", a).some((hit) => hit.docId.startsWith("cardionex")));
  assert.ok(searchLabels("NeuroVex dizziness stopped treatment", b).some((hit) => hit.docId === "neurovex-trial-summary"));
  assert.deepEqual(searchLabels("NeuroVex dizziness stopped treatment", a).filter((hit) => hit.docId.startsWith("neurovex")), []);
});

test("a country with no approved text, or an unknown company, reads nothing", async () => {
  assert.equal((await readableDocuments(doctor("pharma_a", "BR"), client)).size, 0);
  assert.equal((await readableDocuments(doctor("pharma_z", "US"), client)).size, 0);
});

// The access check waits FGA_TIMEOUT_MS, not the SDK's 10 s, and the SDK does apply the option:
// against a server that never answers, a client with a short timeout gives up at that timeout.
test("an access check that gets no answer times out at the client's own timeout", async () => {
  assert.equal(fgaOptions().baseOptions.timeout, FGA_TIMEOUT_MS);
  assert.ok(FGA_TIMEOUT_MS > 10_000);
  const silent = createServer(() => {});
  await new Promise<void>((done) => silent.listen(0, "127.0.0.1", done));
  const { port } = silent.address() as { port: number };
  try {
    const stalled = new OpenFgaClient({ ...fgaOptions(), apiUrl: `http://127.0.0.1:${port}`, baseOptions: { timeout: 200 } });
    await assert.rejects(stalled.check({ user: "user:a", relation: "can_read", object: "document:b" }), /timeout of 200ms exceeded/);
  } finally {
    silent.closeAllConnections();
    silent.close();
  }
});
