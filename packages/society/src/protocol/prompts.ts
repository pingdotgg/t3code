import type { AgentKind } from "./entities.ts";

/**
 * The prompts every agent is told, as the owner and agents read and change them. Built-in
 * prompts ship in the repository's `prompts/`; a changed one is a file of the same name in the
 * data home's prompts folder, and a missing file means the built-in one is used.
 */

export const PROMPT_NAMES = ["primer", "master", "project", "specialist", "plan"] as const;
export type PromptName = (typeof PROMPT_NAMES)[number];

/** `all` for the primer; otherwise the kind of agent the prompt governs. */
export type PromptScope = "all" | AgentKind | "plan";

export interface PromptMeta {
  name: string;
  title: string;
  /** What the prompt governs, in a sentence. */
  governs: string;
  scope: PromptScope;
}

/** One change to a prompt, kept for ever. `before` and `after` are the whole texts. */
export interface PromptChange {
  id: string;
  name: string;
  /** `set`: new text. `reset`: back to the built-in. `restore`: an earlier text put back. `disk`: edited outside the society. */
  action: "set" | "reset" | "restore" | "disk";
  /** An agent's address, `human` for the owner, or `disk` for an edit made outside. */
  by: string;
  note: string;
  before: string;
  after: string;
  before_builtin: boolean;
  after_builtin: boolean;
  at: string;
}

/** A change without its texts, as lists and the event stream carry it. */
export type PromptChangeSummary = Omit<PromptChange, "before" | "after">;

export interface PromptInfo {
  name: string;
  title: string;
  governs: string;
  scope: PromptScope;
  /** The prompt's current text. */
  text: string;
  /** The built-in text, for resetting or diffing. */
  builtin: string;
  /** Whether a changed file overrides the built-in prompt. */
  changed: boolean;
  /** The newest change, if there has been one. */
  last_change: PromptChangeSummary | null;
}

export const PROMPT_META: readonly PromptMeta[] = [
  {
    name: "primer",
    title: "Primer",
    governs: "Shared instructions every agent receives, before its kind's prompt.",
    scope: "all",
  },
  {
    name: "master",
    title: "Master",
    governs: "The master agent: the central entrypoint across all projects.",
    scope: "master",
  },
  {
    name: "project",
    title: "Project agent",
    governs: "Project agents: one per project, managing its work and specialists.",
    scope: "project",
  },
  {
    name: "specialist",
    title: "Specialist",
    governs: "Specialists: task agents spawned to do one assignment.",
    scope: "specialist",
  },
  {
    name: "plan",
    title: "Plan chat",
    governs: "Plan chats: discussing a to-do with the user before it is started.",
    scope: "plan",
  },
];

export function isPromptName(value: unknown): value is PromptName {
  return typeof value === "string" && (PROMPT_NAMES as readonly string[]).includes(value);
}
