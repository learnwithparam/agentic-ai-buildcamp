import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { LangfuseClient } from "@langfuse/client";
import { promptDrift } from "../src/server/desk-prompt";
import { useService } from "../src/server/gateway";
import { definedPrompts, pinPromptVersion } from "../src/server/prompt-store";

// The agent prompts this checkout declares, found by reading the files, so a checkpoint tag that
// holds only some agents publishes and pins only theirs.
const SERVER = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "src", "server");

export function promptFiles(dir = SERVER): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !/\.(test|live)\.ts$/.test(file))
    .map((file) => path.join(dir, file))
    .filter((file) => !file.endsWith("prompt-store.ts") && readFileSync(file, "utf8").includes("definePrompt("));
}

export async function agentPrompts(): Promise<ReadonlyMap<string, string>> {
  for (const file of promptFiles()) await import(pathToFileURL(file).href);
  return definedPrompts();
}

// Every agent prompt at one version for this run: the version the label points at. On production,
// a text that is not the code's stops the run with the command that fixes it.
export async function pinAgentPrompts(label = "production", langfuse = new LangfuseClient()): Promise<Array<{ name: string; version: number }>> {
  const pins: Array<{ name: string; version: number }> = [];
  for (const [name, code] of await agentPrompts()) {
    const prompt = await langfuse.prompt.get(name, { label, type: "text", cacheTtlSeconds: 0 }).catch(() => null);
    if (!prompt) throw new Error(`The prompt "${name}" has no ${label} version in Langfuse. Publish it first: npm run prompt:publish -- --agents`);
    const drift = promptDrift(prompt.prompt, label, code, name);
    if (drift) throw new Error(drift);
    pinPromptVersion(name, prompt.version);
    pins.push({ name, version: prompt.version });
  }
  return pins;
}

// A new version only for a prompt whose text changed, so the version history is the change history.
export async function publishAgentPrompts(langfuse: LangfuseClient, label: string): Promise<string[]> {
  const published: string[] = [];
  for (const [name, code] of await agentPrompts()) {
    const current = await langfuse.prompt.get(name, { label, type: "text", cacheTtlSeconds: 0 }).catch(() => null);
    if (current?.prompt === code) continue;
    await langfuse.prompt.create({ name, type: "text", prompt: code, labels: [label] });
    published.push(name);
  }
  return published;
}

// The one way a measure starts: the eval-runner key, and every agent prompt pinned to its production
// version. scripts/agent-prompts.test.ts fails a script that calls useService("eval-runner") itself.
export async function evalRunner(): Promise<Array<{ name: string; version: number }>> {
  useService("eval-runner");
  return pinAgentPrompts();
}
