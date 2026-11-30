import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CHECK_IDS, GUIDE, composeMajor, parseComposePs, portsToTry, stackReadFailure, unhealthy } from "./doctor";

// Measured 28 Nov 2026: a checkout without langfuse/.env made compose stop on a missing variable,
// and the doctor said "Start Docker first" while Docker ran, then called port 5174 taken.
test("a stack that cannot be read names compose's reason, and only a stopped Docker says start Docker", () => {
  const missing = stackReadFailure("langfuse", "error while interpolating services.langfuse-web.environment.X: required variable X is missing a value: run npm run langfuse:code-eval\n");
  assert.match(missing.detail, /langfuse settings have no X/);
  assert.equal(missing.fix, "Run npm run setup. It writes the Langfuse settings.");
  assert.equal(missing.allDown, false, "the containers' state is unknown, so no port is called taken");
  const stopped = stackReadFailure("infra", "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?");
  assert.equal(stopped.fix, "Start Docker first, then run this again.");
  assert.equal(stopped.allDown, true);
  const other = stackReadFailure("infra", "yaml: line 3: mapping values are not allowed\nmore");
  assert.match(other.detail, /could not read the infra containers: yaml: line 3/);
  assert.equal(other.allDown, false);
});

test("every doctor check has its own section in the troubleshooting page", () => {
  const guide = readFileSync(GUIDE, "utf8");
  for (const id of CHECK_IDS) assert.ok(guide.includes(`<a id="${id}"></a>`), `${GUIDE} has no section for the ${id} check`);
});

test("docker compose ps output reads in both shapes", () => {
  const row = { Service: "keycloak", State: "running", Health: "healthy" };
  assert.deepEqual(parseComposePs(`${JSON.stringify(row)}\n${JSON.stringify({ ...row, Service: "openfga" })}\n`).map((s) => s.Service), ["keycloak", "openfga"]);
  assert.deepEqual(parseComposePs(JSON.stringify([row])), [row]);
  assert.deepEqual(parseComposePs(""), []);
});

test("a missing, stopped or unhealthy service is named with its state", () => {
  const states = [
    { Service: "postgres", State: "running", Health: "healthy" },
    { Service: "keycloak", State: "running", Health: "starting" },
    { Service: "openfga", State: "exited" },
    { Service: "minio", State: "running", Health: "" }
  ];
  assert.deepEqual(unhealthy(states, ["postgres", "keycloak", "openfga", "minio", "redis"]), ["keycloak (starting)", "openfga (exited)", "redis (not started)"]);
});

test("compose v1 is too old, v2 and later pass", () => {
  assert.equal(composeMajor("2.29.1"), 2);
  assert.equal(composeMajor("v2.40.0\n"), 2);
  assert.equal(composeMajor("1.29.2"), 1);
});

test("only a down service's port is tried, so a running stack never blames itself", () => {
  assert.deepEqual(portsToTry([]), []);
  assert.deepEqual(portsToTry(["infra:openfga", "langfuse:redis"]), [[8280, "OpenFGA"]]);
});

// A key that does not allow the provider's models also gets 403 (model_not_allowed). Told only to
// copy the key again, a student who switched MODEL_PROVIDER to anthropic copies a good key forever.
test("a refused key names the models it must allow on the chosen provider", async () => {
  const { refusedKeyHint } = await import("./doctor");
  const hint = refusedKeyHint("anthropic");
  for (const model of ["anthropic:claude-sonnet-5-5", "anthropic:claude-haiku-5-5"]) assert.ok(hint.includes(model), `${model} is named`);
  assert.match(hint, /GATEWAY_KEY_MEDINFO_APP/);
});
