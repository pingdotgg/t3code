import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { describeDynamicToolTitle, searchToolLabelParts } from "./toolActivity.ts";

interface ClaudeTool {
  readonly icon: "agent" | "check" | "command" | "eye" | "globe" | "message" | "search" | "zap";
  readonly title: (input: unknown, resolve: M) => string;
}

function inputText(input: unknown, key: string): string | undefined {
  const value = typeof input === "object" && input !== null ? Reflect.get(input, key) : undefined;
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

// Claude Code's own tools. A tool missing here shows its raw name and a wrench.
const CLAUDE_TOOLS: Readonly<Record<string, ClaudeTool>> = {
  ToolSearch: {
    icon: "search",
    title: (input, resolve) =>
      resolve(
        inputText(input, "query")?.startsWith("select:") ? msg("Load tools") : msg("Search tools"),
      ),
  },
  advisor: { icon: "agent", title: (_, resolve) => resolve(msg("Ask advisor")) },
  TaskCreate: {
    icon: "check",
    title: (input, resolve) => {
      const subject = inputText(input, "subject");
      return resolve(subject ? msg`Add task: ${{ subject }}` : msg("Add task"));
    },
  },
  TaskUpdate: { icon: "check", title: (_, resolve) => resolve(msg("Update task")) },
  TaskStop: { icon: "zap", title: (_, resolve) => resolve(msg("Stop background task")) },
  Artifact: { icon: "globe", title: (_, resolve) => resolve(msg("Use artifacts")) },
  ArtifactComments: {
    icon: "message",
    title: (_, resolve) => resolve(msg("Check artifact comments")),
  },
  AskUserQuestion: { icon: "message", title: (_, resolve) => resolve(msg("Ask a question")) },
  Monitor: {
    icon: "eye",
    title: (input, resolve) => {
      const description = inputText(input, "description");
      return resolve(description ? msg`Monitor: ${{ description }}` : msg("Monitor a command"));
    },
  },
  SendMessage: { icon: "agent", title: (_, resolve) => resolve(msg("Message an agent")) },
  ListAgents: { icon: "agent", title: (_, resolve) => resolve(msg("List agents")) },
  Workflow: { icon: "agent", title: (_, resolve) => resolve(msg("Run a workflow")) },
  EnterWorktree: { icon: "command", title: (_, resolve) => resolve(msg("Enter a worktree")) },
  StructuredOutput: { icon: "check", title: (_, resolve) => resolve(msg("Report result")) },
};

function claudeTool(toolName: string | null | undefined): ClaudeTool | undefined {
  return toolName != null && Object.hasOwn(CLAUDE_TOOLS, toolName)
    ? CLAUDE_TOOLS[toolName]
    : undefined;
}

export function claudeToolIcon(
  toolName: string | null | undefined,
): ClaudeTool["icon"] | undefined {
  return claudeTool(toolName)?.icon;
}

/** @public */
export function dynamicToolTitle(
  toolName: string | null | undefined,
  input: unknown,
  retainedTitle?: string | null,
  resolve: M = mSource,
): string | undefined {
  const title = describeDynamicToolTitle(toolName, input, retainedTitle);
  switch (title?.kind) {
    case undefined:
      return claudeTool(toolName)?.title(input, resolve);
    case "title":
      return title.title;
    case "computer-use":
      return resolve(msg("Computer use"));
    case "run-javascript":
      return resolve(msg("Run JavaScript"));
    case "skill":
      return resolve(msg`Skill: ${{ name: title.name }}`);
  }
}

/** @public */
export function formatSearchToolLabel(
  data: Record<string, unknown> | undefined,
  resolve: M = mSource,
): string | undefined {
  const { query, glob, target } = searchToolLabelParts(data);
  const scope = target ?? glob;
  if (query && scope) return resolve(msg`Searched ${{ query }} in ${{ target: scope }}`);
  if (glob && target) return resolve(msg`Searched files ${{ glob }} in ${{ target }}`);
  if (glob) return resolve(msg`Searched files ${{ glob }}`);
  if (query) return resolve(msg`Searched ${{ query }}`);
  if (target) return resolve(msg`Searched in ${{ target }}`);
  return undefined;
}

/** @public */
export function formatReadToolLabel(path: string, extraCount = 0, resolve: M = mSource): string {
  const trimmed = path.trim();
  if (!trimmed) {
    return extraCount > 0
      ? resolve(msg`Read file +${{ count: extraCount }} more`)
      : resolve(msg("Read file"));
  }
  return extraCount > 0
    ? resolve(msg`Read ${{ path: trimmed }} +${{ count: extraCount }} more`)
    : resolve(msg`Read ${{ path: trimmed }}`);
}
