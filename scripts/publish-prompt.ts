import "../src/server/load-env";
import { LangfuseClient } from "@langfuse/client";
import { env } from "../src/server/env";
import { publishAgentPrompts } from "./agent-prompts";
import { PROMPT_VARIANTS } from "./prompt-variants";
import { runMain } from "./run-main";

type WorkshopPromptVariant = keyof typeof PROMPT_VARIANTS;

function resolvePromptVariant(variantName: string): {
  name: WorkshopPromptVariant;
  prompt: string;
} {
  const normalizedVariantName = variantName.trim() || "default";

  if (normalizedVariantName in PROMPT_VARIANTS) {
    const name = normalizedVariantName as WorkshopPromptVariant;
    return { name, prompt: PROMPT_VARIANTS[name] };
  }

  throw new Error(
    `Unsupported WORKSHOP_PROMPT_VARIANT "${variantName}". ` +
      `Supported variants: ${Object.keys(PROMPT_VARIANTS).join(", ")}.`
  );
}

async function main() {
  // A variant for one publish is a flag, since the env file wins over the shell.
  const variantFlag = process.argv.indexOf("--variant");
  const variant = resolvePromptVariant((variantFlag >= 0 ? process.argv[variantFlag + 1] : "") || env.workshopPromptVariant);

  if (!env.langfusePublicKey || !env.langfuseSecretKey) {
    throw new Error("Langfuse credentials are required to publish prompts.");
  }

  const langfuse = new LangfuseClient({
    publicKey: env.langfusePublicKey,
    secretKey: env.langfuseSecretKey,
    baseUrl: env.langfuseBaseUrl
  });

  // .env wins over the shell (load-env overrides), so a label for one publish is a flag:
  // `npm run prompt:publish -- --label staging` leaves production where it is.
  const flag = process.argv.indexOf("--label");
  const label = (flag >= 0 ? process.argv[flag + 1] : "") || env.langfusePromptLabel || "production";

  // --agents publishes every other agent's prompt (src/server/prompt-store.ts), each under its own
  // name, and only those whose text changed.
  if (process.argv.includes("--agents")) {
    const published = await publishAgentPrompts(langfuse, label);
    console.log(published.length ? `Published ${published.join(", ")} with label "${label}".` : `Every agent prompt already matches the code at label "${label}".`);
    return;
  }

  const name = env.langfusePromptName || "hcp-medinfo-agent";
  // Setup runs this every time, so a label that already holds this text gets no new version.
  const current = await langfuse.prompt.get(name, { label, cacheTtlSeconds: 0 }).catch(() => null);
  if (current?.prompt === variant.prompt) {
    console.log(`Prompt "${name}" at label "${label}" is already the ${variant.name} variant.`);
    return;
  }

  await langfuse.prompt.create({
    name,
    type: "text",
    prompt: variant.prompt,
    labels: [label]
  });

  console.log(`Published prompt "${name}" (${variant.name} variant) with label "${label}".`);
}

void runMain(main, { name: "Prompt publish" });
