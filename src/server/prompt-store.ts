import { LangfuseClient, type TextPromptClient } from "@langfuse/client";
import { env } from "./env";

// Every agent's prompt lives in Langfuse prompt management under its own name, with a version and a
// label, so a prompt change is a new version a person can review, compare and roll back, and each
// generation links to the version it ran. The text in the code is what `npm run prompt:publish --
// --agents` sends, and the fallback when Langfuse cannot be reached, so a doctor still gets an answer.
// A script that measures pins every prompt to one version and refuses a production prompt that is
// not the code's text (scripts/agent-prompts.ts), so a run never measures text nobody can see.

export type PromptHandle = { name: string; fallback: string };
export type ReadPrompt = { text: string; langfusePrompt?: TextPromptClient };

const declared = new Map<string, string>();

// One call per prompt, where the agent that sends it is written. A second prompt under the same
// name is refused: two texts under one name would make the drift check compare the wrong one.
export function definePrompt(name: string, fallback: string): PromptHandle {
  const known = declared.get(name);
  if (known !== undefined && known !== fallback) throw new Error(`Two prompts are named "${name}".`);
  declared.set(name, fallback);
  return { name, fallback };
}

export const definedPrompts = (): ReadonlyMap<string, string> => new Map(declared);

const langfuse = new LangfuseClient();
const pinned = new Map<string, number>();

export function pinPromptVersion(name: string, version: number) {
  pinned.set(name, version);
}

// A pinned prompt that cannot be read is an error, never the fallback, so a measure cannot pass on
// a prompt it did not pin. Unpinned, the label the app is deployed with, else the code's text.
export async function readPrompt(handle: PromptHandle): Promise<ReadPrompt> {
  const version = pinned.get(handle.name);
  if (version !== undefined) {
    const prompt = await langfuse.prompt.get(handle.name, { version, type: "text" });
    return { text: prompt.prompt, langfusePrompt: prompt };
  }
  try {
    const prompt = await langfuse.prompt.get(handle.name, { label: env.langfusePromptLabel, type: "text" });
    return { text: prompt.prompt, langfusePrompt: prompt };
  } catch {
    return { text: handle.fallback };
  }
}
