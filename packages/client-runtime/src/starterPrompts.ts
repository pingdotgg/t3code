import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { msg, type Msg } from "gt-i18n";

import type { EnvironmentThreadShell } from "./state/models.ts";
import { isBotThreadId } from "./state/projects.ts";

export interface StarterPrompt {
  readonly id: string;
  readonly title: string | Msg;
  /** Works as sent: where details are missing, it has the agent ask for them. */
  readonly prompt: string | Msg;
}

export const STARTER_PROMPTS: ReadonlyArray<StarterPrompt> = [
  {
    id: "summarize",
    title: msg("Summarize a folder"),
    prompt: msg(
      "Read the files in this folder and summarize them in plain language, with a table of the key points.",
    ),
  },
  {
    id: "draft",
    title: msg("Draft a document"),
    prompt: msg("Help me write a document. Ask me what it is for and who will read it."),
  },
  {
    id: "fix",
    title: msg("Fix a bug"),
    prompt: msg(
      "Help me fix a bug. Ask me what is going wrong, then find the cause, fix it and add a test.",
    ),
  },
  {
    id: "review",
    title: msg("Review a pull request"),
    prompt: msg(
      "Review a pull request for bugs and missing error handling. Ask me which one to review.",
    ),
  },
];

const NEWCOMER_THREAD_LIMIT = 10;

/** Starter prompts are for people who are new here; a full thread list means they are not. */
export function offersStarterPrompts(
  threads: ReadonlyArray<Pick<EnvironmentThreadShell, "id" | "lineage">>,
): boolean {
  let count = 0;
  for (const thread of threads) {
    if (isBotThreadId(thread.id) || !isListedThreadLineage(thread.lineage)) continue;
    count += 1;
    if (count >= NEWCOMER_THREAD_LIMIT) return false;
  }
  return true;
}
