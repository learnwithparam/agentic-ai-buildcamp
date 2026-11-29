// The providers a student can run every agent on, picked with MODEL_PROVIDER (lesson 10). Each
// names the gateway connection the student added in Langfuse, the path the gateway serves its
// format on, and its two models: the chat model writes for the doctor, the stage model runs the
// short structured stages. CHAT_MODEL and STAGE_MODEL override them.
//
// This table is the one list of providers. gateway.ts calls through it, and setup, the doctor and
// .env.example name the same providers (src/server/gateway.test.ts checks). It imports nothing, so
// setup can read it before anything else is installed or configured.
export const PROVIDERS = {
  openrouter: { connection: "openrouter", path: "/openai/v1", chat: "openai/gpt-6-luna", stage: "openai/gpt-6-luna", key: "an OpenRouter key" },
  anthropic: { connection: "anthropic", path: "/anthropic/v1", chat: "claude-sonnet-5-5", stage: "claude-haiku-5-5", key: "an Anthropic key" }
} as const;
export type Provider = keyof typeof PROVIDERS;

export function providerOf(name: string): Provider {
  if (name in PROVIDERS) return name as Provider;
  throw new Error(`MODEL_PROVIDER is "${name}". It must be one of: ${Object.keys(PROVIDERS).join(", ")} (lesson 10).`);
}

// The models a service's gateway key must allow on this provider, as the gateway names them.
export function gatewayModels(provider: Provider): string[] {
  const { connection, chat, stage } = PROVIDERS[provider];
  return [...new Set([chat, stage])].map((model) => `${connection}:${model}`);
}
