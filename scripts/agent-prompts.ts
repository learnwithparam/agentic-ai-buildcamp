import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { LangfuseClient } from "@langfuse/client";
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

// The label a measure pins: `--label staging` measures a change published there before it reaches
// production. The flag, not LANGFUSE_PROMPT_LABEL, because .env wins over the shell.
export function measureLabel(argv: string[]): string {
  const flag = argv.indexOf("--label");
  return (flag >= 0 ? argv[flag + 1] : "") || "production";
}

// On every label the pinned text is the code's, so a measure scores what this checkout holds.
export function pinDrift(published: string, code: string, name: string, label: string): string | null {
  if (published === code) return null;
  const line = code.split("\n").findIndex((text, i) => text !== published.split("\n")[i]);
  return `The ${label} prompt "${name}" in Langfuse is not the code's text (first difference at line ${line + 1}). Publish it first: npm run prompt:publish -- --agents --label ${label}`;
}

// Every agent prompt at one version for this run: the version the label points at. On production,
// a text that is not the code's stops the run with the command that fixes it.
export async function pinAgentPrompts(label = "production", langfuse = new LangfuseClient()): Promise<Array<{ name: string; version: number }>> {
  const pins: Array<{ name: string; version: number }> = [];
  for (const [name, code] of await agentPrompts()) {
    const prompt = await langfuse.prompt.get(name, { label, type: "text", cacheTtlSeconds: 0 }).catch(() => null);
    if (!prompt) throw new Error(`The prompt "${name}" has no ${label} version in Langfuse. Publish it first: npm run prompt:publish -- --agents`);
    const drift = pinDrift(prompt.prompt, code, name, label);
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
  return pinAgentPrompts(measureLabel(process.argv));
}
