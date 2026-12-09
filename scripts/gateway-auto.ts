/**
 * Set up the AI gateway in Langfuse without clicks (lesson 10).
 *
 * It signs in as the workshop learner, then makes sure of three things:
 *   - a connection for each provider the models use (OpenRouter, and Anthropic when that is the
 *     provider), each with the key from .env;
 *   - the medinfo-app and eval-runner service keys, each allowed the provider's models, with a
 *     $1 daily budget;
 *   - the two keys written to .env as GATEWAY_KEY_MEDINFO_APP and GATEWAY_KEY_EVAL_RUNNER.
 *
 * A key that the gateway still accepts is left alone, so running it again changes nothing. A key
 * it rejects is revoked and replaced. The keys are never printed.
 *
 *   npm run langfuse:gateway-auto
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { gatewayModels, PROVIDERS, providerOf, type Provider } from "../src/server/providers";
import { runMain } from "./run-main";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const envFile = path.join(root, ".env");
export const LANGFUSE_URL = "http://localhost:5174";
export const GATEWAY_URL = "http://localhost:3031";
const LEARNER = { email: "learner@workshop.local", password: "workshop-password" };
const DAILY_BUDGET_USD = 1;
const SERVICES = [
  { name: "medinfo-app", envName: "GATEWAY_KEY_MEDINFO_APP" },
  { name: "eval-runner", envName: "GATEWAY_KEY_EVAL_RUNNER" }
] as const;

// The key each connection is made with. OpenRouter also serves the embeddings on every provider.
const CREDENTIAL_NAME: Record<string, string> = { openrouter: "OPENAI_API_KEY", anthropic: "ANTHROPIC_API_KEY" };

// The models a service key must allow: the provider's chat and stage models, and the embedding model.
export function allowedModelsFor(provider: Provider, embedding = embeddingModel()): string[] {
  return [...gatewayModels(provider), embedding];
}

function embeddingModel(): string {
  return `${process.env.EMBEDDING_CONNECTION ?? "openrouter"}:${process.env.EMBEDDING_MODEL ?? "openai/text-embedding-3-small"}`;
}

// The connections the models need, each with the env name of its key.
export function connectionsFor(provider: Provider): Array<{ connection: string; credentialName: string }> {
  const connections = new Set([PROVIDERS[provider].connection, "openrouter"]);
  return [...connections].map((connection) => ({
    connection,
    credentialName: connection === PROVIDERS[provider].connection ? (CREDENTIAL_NAME[connection] ?? "") : "OPENAI_API_KEY"
  }));
}

// Write one KEY=value line, replacing an existing line for that key. The file keeps its mode.
export function withEnvValue(text: string, name: string, value: string): string {
  const line = `${name}=${value}`;
  const pattern = new RegExp(`^${name}=.*$`, "m");
  if (pattern.test(text)) return text.replace(pattern, line);
  return `${text}${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`;
}

class Langfuse {
  private cookies = new Map<string, string>();

  private headers(extra: Record<string, string> = {}) {
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    return { ...extra, ...(cookie ? { cookie } : {}) };
  }

  private keep(response: Response) {
    for (const raw of response.headers.getSetCookie()) {
      const [pair] = raw.split(";");
      const at = pair.indexOf("=");
      this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
  }

  async signIn(): Promise<string> {
    const csrf = await fetch(`${LANGFUSE_URL}/api/auth/csrf`, { headers: this.headers() });
    this.keep(csrf);
    const { csrfToken } = (await csrf.json()) as { csrfToken: string };
    const body = new URLSearchParams({ csrfToken, email: LEARNER.email, password: LEARNER.password, json: "true" });
    const login = await fetch(`${LANGFUSE_URL}/api/auth/callback/credentials`, {
      method: "POST",
      headers: this.headers({ "content-type": "application/x-www-form-urlencoded" }),
      body,
      redirect: "manual"
    });
    this.keep(login);
    const session = (await (await fetch(`${LANGFUSE_URL}/api/auth/session`, { headers: this.headers() })).json()) as {
      user?: { organizations?: Array<{ id: string; name: string }> };
    };
    const orgs = session.user?.organizations ?? [];
    const org = orgs.find((item) => item.name === "Workshop") ?? orgs[0];
    if (!org) throw new Error(`The learner account ${LEARNER.email} has no organization. Run npm run setup, then try again.`);
    return org.id;
  }

  async query<T>(procedure: string, input: unknown): Promise<T> {
    const params = new URLSearchParams({ batch: "1", input: JSON.stringify({ 0: { json: input } }) });
    const response = await fetch(`${LANGFUSE_URL}/api/trpc/${procedure}?${params}`, { headers: this.headers() });
    return this.unwrap<T>(procedure, response);
  }

  async mutate<T>(procedure: string, input: unknown): Promise<T> {
    const response = await fetch(`${LANGFUSE_URL}/api/trpc/${procedure}?batch=1`, {
      method: "POST",
      headers: this.headers({ "content-type": "application/json" }),
      body: JSON.stringify({ 0: { json: input } })
    });
    return this.unwrap<T>(procedure, response);
  }

  private async unwrap<T>(procedure: string, response: Response): Promise<T> {
    const [entry] = (await response.json()) as Array<{ result?: { data?: { json?: T } }; error?: { json?: { message?: string } } }>;
    if (entry?.error) throw new Error(`${procedure}: ${entry.error.json?.message ?? "failed"}`);
    if (entry?.result?.data?.json === undefined) throw new Error(`${procedure}: no answer from Langfuse`);
    return entry.result.data.json;
  }
}

// The gateway's own check: 401 for a key it does not know, 200 for one it accepts.
async function gatewayAccepts(key: string): Promise<boolean> {
  if (!key) return false;
  const response = await fetch(`${GATEWAY_URL}/openai/v1/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
  return response.ok;
}

async function ensureConnections(langfuse: Langfuse, orgId: string, provider: Provider, env: Record<string, string | undefined>) {
  const { data } = await langfuse.query<{ data: Array<{ name: string; provider: string }> }>("aiGateway.listConnections", { orgId });
  for (const { connection, credentialName } of connectionsFor(provider)) {
    const have = data.some((item) => item.provider === connection.toUpperCase());
    if (have) continue;
    const credential = env[credentialName];
    if (!credential) throw new Error(`${credentialName} is empty in .env. Put the ${connection} key on that line, then run this again.`);
    await langfuse.mutate("aiGateway.createConnection", { orgId, name: connection, provider: connection.toUpperCase(), credential });
    console.log(`Connected ${connection} in the gateway.`);
  }
}

async function ensureServiceKey(langfuse: Langfuse, orgId: string, service: (typeof SERVICES)[number], allowedModels: string[], text: string) {
  const env = parseEnv(text);
  if (await gatewayAccepts(env[service.envName] ?? "")) {
    console.log(`${service.envName} still works, so it stays.`);
    return text;
  }
  const { data } = await langfuse.query<{ data: Array<{ apiKey: { id: string; note: string | null } }> }>("aiGateway.listApiKeys", { orgId });
  for (const item of data.filter((row) => row.apiKey.note === service.name)) {
    await langfuse.mutate("aiGateway.revokeApiKey", { orgId, apiKeyId: item.apiKey.id });
  }
  const created = await langfuse.mutate<{ secretKey: string }>("aiGateway.createApiKey", {
    orgId,
    name: service.name,
    issuedAs: "serviceAccount",
    allowedModels,
    spendLimit: { interval: "DAILY", limitUsd: DAILY_BUDGET_USD }
  });
  // The gateway can take a moment to see a new key.
  for (let attempt = 0; attempt < 15 && !(await gatewayAccepts(created.secretKey)); attempt++) await new Promise((resolve) => setTimeout(resolve, 2_000));
  console.log(`Made the ${service.name} gateway key, daily budget $${DAILY_BUDGET_USD}.`);
  return withEnvValue(text, service.envName, created.secretKey);
}

async function main() {
  if (!existsSync(envFile)) throw new Error(".env is missing. Run npm run setup first.");
  const env = parseEnv(readFileSync(envFile, "utf8"));
  const provider = providerOf(env.MODEL_PROVIDER || "openrouter");
  const allowedModels = allowedModelsFor(provider);
  const langfuse = new Langfuse();
  const orgId = await langfuse.signIn();
  await ensureConnections(langfuse, orgId, provider, env);
  let text = readFileSync(envFile, "utf8");
  for (const service of SERVICES) text = await ensureServiceKey(langfuse, orgId, service, allowedModels, text);
  writeFileSync(envFile, text, { mode: 0o600 });
  console.log(`The gateway is ready for ${provider}. Models: ${allowedModels.join(", ")}.`);
}

const isDirectRun = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) void runMain(main, { name: "Gateway setup" });
