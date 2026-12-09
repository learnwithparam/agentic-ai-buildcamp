import assert from "node:assert/strict";
import { test } from "node:test";
import { allowedModelsFor, connectionsFor, withEnvValue } from "./gateway-auto";

test("a service key is allowed the provider's models and the embedding model", () => {
  assert.deepEqual(allowedModelsFor("openrouter", "openrouter:openai/text-embedding-3-small"), [
    "openrouter:openai/gpt-6-luna",
    "openrouter:openai/text-embedding-3-small"
  ]);
});

test("Anthropic also needs the OpenRouter connection, for the embeddings", () => {
  assert.deepEqual(connectionsFor("anthropic"), [
    { connection: "anthropic", credentialName: "ANTHROPIC_API_KEY" },
    { connection: "openrouter", credentialName: "OPENAI_API_KEY" }
  ]);
  assert.deepEqual(connectionsFor("openrouter"), [{ connection: "openrouter", credentialName: "OPENAI_API_KEY" }]);
});

test("a key line is replaced in place, and a new key is added at the end", () => {
  assert.equal(withEnvValue("A=1\nGATEWAY_KEY_MEDINFO_APP=old\nB=2\n", "GATEWAY_KEY_MEDINFO_APP", "new"), "A=1\nGATEWAY_KEY_MEDINFO_APP=new\nB=2\n");
  assert.equal(withEnvValue("A=1", "GATEWAY_KEY_EVAL_RUNNER", "x"), "A=1\nGATEWAY_KEY_EVAL_RUNNER=x\n");
});
