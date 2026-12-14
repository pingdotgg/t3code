import { mSource, msg, part, plural, select } from "gt-i18n";
import type { M } from "gt-i18n";

import { describeDynamicToolTitle, searchToolLabelParts } from "./toolActivity.ts";

interface ClaudeTool {
  readonly icon: "agent" | "check" | "command" | "eye" | "globe" | "message" | "search" | "zap";
  /** `status` is a tool lifecycle status: "inProgress" reads as running, "completed" as done. */
  readonly title: (input: unknown, status: string, resolve: M) => string;
  /** One line for several calls folded into a group. */
  readonly grouped: (count: number, resolve: M) => string;
}

function inputText(input: unknown, key: string): string | undefined {
  const value = typeof input === "object" && input !== null ? Reflect.get(input, key) : undefined;
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

// Claude Code's own tools. A tool missing here shows its raw name and a wrench.
const CLAUDE_TOOLS: Readonly<Record<string, ClaudeTool>> = {
  ToolSearch: {
    icon: "search",
    title: (input, status, resolve) =>
      resolve(
        inputText(input, "query")?.startsWith("select:")
          ? msg`${select(
              { status },
              { inProgress: "Loading tools", completed: "Loaded tools", other: "Load tools" },
            )}`
          : msg`${select(
              { status },
              { inProgress: "Searching tools", completed: "Searched tools", other: "Search tools" },
            )}`,
      ),
    grouped: (count, resolve) =>
      resolve(
        msg`${plural(
          { count },
          { "=1": "Searched tools", other: part`Searched tools ${{ count }} times` },
        )}`,
      ),
  },
  advisor: {
    icon: "agent",
    title: (_, status, resolve) =>
      resolve(
        msg`${select(
          { status },
          { inProgress: "Asking advisor", completed: "Asked advisor", other: "Ask advisor" },
        )}`,
      ),
    grouped: (count, resolve) =>
      resolve(
        msg`${plural(
          { count },
          { "=1": "Asked advisor", other: part`Asked advisor ${{ count }} times` },
        )}`,
      ),
  },
  TaskCreate: {
    icon: "check",
    title: (input, status, resolve) => {
      const subject = inputText(input, "subject");
      return resolve(
        subject
          ? msg`${select(
              { status },
              {
                inProgress: part`Adding task: ${{ subject }}`,
                completed: part`Added task: ${{ subject }}`,
                other: part`Add task: ${{ subject }}`,
              },
            )}`
          : msg`${select(
              { status },
              { inProgress: "Adding task", completed: "Added task", other: "Add task" },
            )}`,
      );
    },
    grouped: (count, resolve) =>
      resolve(
        msg`${plural(
          { count },
          { one: part`Added ${{ count }} task`, other: part`Added ${{ count }} tasks` },
        )}`,
      ),
  },
  TaskUpdate: {
    icon: "check",
    title: (_, status, resolve) =>
      resolve(
        msg`${select(
          { status },
          { inProgress: "Updating task", completed: "Updated task", other: "Update task" },
        )}`,
      ),
    grouped: (count, resolve) =>
      resolve(
        msg`${plural(
          { count },
          { one: part`Updated ${{ count }} task`, other: part`Updated ${{ count }} tasks` },
        )}`,
      ),
  },
  TaskStop: {
    icon: "zap",
    title: (_, status, resolve) =>
      resolve(
        msg`${select(
          { status },
          {
            inProgress: "Stopping background task",
            completed: "Stopped background task",
            other: "Stop background task",
          },
        )}`,
      ),
    grouped: (count, resolve) =>
      resolve(
        msg`${plural(
          { count },
          {
            one: part`Stopped ${{ count }} background task`,
            other: part`Stopped ${{ count }} background tasks`,
          },
        )}`,
      ),
  },
  Artifact: {
    icon: "globe",
    title: (_, status, resolve) =>
      resolve(
        msg`${select(
          { status },
          { inProgress: "Using artifacts", completed: "Used artifacts", other: "Use artifacts" },
        )}`,
      ),
    grouped: (count, resolve) =>
      resolve(
        msg`${plural(
          { count },
          { "=1": "Used artifacts", other: part`Used artifacts ${{ count }} times` },
        )}`,
      ),
  },
  ArtifactComments: {
    icon: "message",
    title: (_, status, resolve) =>
      resolve(
        msg`${select(
          { status },
          {
            inProgress: "Checking artifact comments",
            completed: "Checked artifact comments",
            other: "Check artifact comments",
          },
        )}`,
      ),
    grouped: (count, resolve) =>
      resolve(
        msg`${plural(
          { count },
          {
            "=1": "Checked artifact comments",
            other: part`Checked artifact comments ${{ count }} times`,
          },
        )}`,
      ),
  },
  AskUserQuestion: {
    icon: "message",
    title: (_, status, resolve) =>
      resolve(
        msg`${select(
          { status },
          {
            inProgress: "Asking a question",
            completed: "Asked a question",
            other: "Ask a question",
          },
        )}`,
      ),
    grouped: (count, resolve) =>
      resolve(
        msg`${plural(
          { count },
          { one: part`Asked ${{ count }} question`, other: part`Asked ${{ count }} questions` },
        )}`,
      ),
  },
  Monitor: {
    icon: "eye",
    title: (input, status, resolve) => {
      const description = inputText(input, "description");
      return resolve(
        description
          ? msg`${select(
              { status },
              {
                inProgress: part`Monitoring: ${{ description }}`,
                completed: part`Monitored: ${{ description }}`,
                other: part`Monitor: ${{ description }}`,
              },
            )}`
          : msg`${select(
              { status },
              {
                inProgress: "Monitoring a command",
                completed: "Monitored a command",
                other: "Monitor a command",
              },
            )}`,
      );
    },
    grouped: (count, resolve) =>
      resolve(
        msg`${plural(
          { count },
          {
            one: part`Monitored ${{ count }} command`,
            other: part`Monitored ${{ count }} commands`,
          },
        )}`,
      ),
  },
  SendMessage: {
    icon: "agent",
    title: (_, status, resolve) =>
      resolve(
        msg`${select(
          { status },
          {
            inProgress: "Messaging an agent",
            completed: "Messaged an agent",
            other: "Message an agent",
          },
        )}`,
      ),
    grouped: (count, resolve) =>
      resolve(
        msg`${plural(
          { count },
          {
            one: part`Sent ${{ count }} message to an agent`,
            other: part`Sent ${{ count }} messages to agents`,
          },
        )}`,
      ),
  },
  ListAgents: {
    icon: "agent",
    title: (_, status, resolve) =>
      resolve(
        msg`${select(
          { status },
          { inProgress: "Listing agents", completed: "Listed agents", other: "List agents" },
        )}`,
      ),
    grouped: (count, resolve) =>
      resolve(
        msg`${plural(
          { count },
          { "=1": "Listed agents", other: part`Listed agents ${{ count }} times` },
        )}`,
      ),
  },
  Workflow: {
    icon: "agent",
    title: (_, status, resolve) =>
      resolve(
        msg`${select(
          { status },
          {
            inProgress: "Running a workflow",
            completed: "Ran a workflow",
            other: "Run a workflow",
          },
        )}`,
      ),
    grouped: (count, resolve) =>
      resolve(
        msg`${plural(
          { count },
          { one: part`Ran ${{ count }} workflow`, other: part`Ran ${{ count }} workflows` },
        )}`,
      ),
  },
  EnterWorktree: {
    icon: "command",
    title: (_, status, resolve) =>
      resolve(
        msg`${select(
          { status },
          {
            inProgress: "Entering a worktree",
            completed: "Entered a worktree",
            other: "Enter a worktree",
          },
        )}`,
      ),
    grouped: (count, resolve) =>
      resolve(
        msg`${plural(
          { count },
          { one: part`Entered ${{ count }} worktree`, other: part`Entered ${{ count }} worktrees` },
        )}`,
      ),
  },
  StructuredOutput: {
    icon: "check",
    title: (_, status, resolve) =>
      resolve(
        msg`${select(
          { status },
          { inProgress: "Reporting result", completed: "Reported result", other: "Report result" },
        )}`,
      ),
    grouped: (count, resolve) =>
      resolve(
        msg`${plural(
          { count },
          { one: part`Reported ${{ count }} result`, other: part`Reported ${{ count }} results` },
        )}`,
      ),
  },
};

function claudeTool(toolName: string | null | undefined): ClaudeTool | undefined {
  return toolName != null && Object.hasOwn(CLAUDE_TOOLS, toolName)
    ? CLAUDE_TOOLS[toolName]
    : undefined;
}

export function isClaudeTool(toolName: string | null | undefined): toolName is string {
  return claudeTool(toolName) !== undefined;
}

export function claudeToolIcon(
  toolName: string | null | undefined,
): ClaudeTool["icon"] | undefined {
  return claudeTool(toolName)?.icon;
}

/** The group line for `count` finished calls of a Claude tool; undefined for other tools or none. */
export function claudeToolGroupLabel(
  toolName: string | null | undefined,
  count: number,
  resolve: M = mSource,
): string | undefined {
  return count > 0 ? claudeTool(toolName)?.grouped(count, resolve) : undefined;
}

/** @public Pass the call's lifecycle `status` so a Claude tool reads as running or done. */
export function dynamicToolTitle(
  toolName: string | null | undefined,
  input: unknown,
  retainedTitle?: string | null,
  resolve: M = mSource,
  status?: string,
): string | undefined {
  const title = describeDynamicToolTitle(toolName, input, retainedTitle);
  switch (title?.kind) {
    case undefined:
      return claudeTool(toolName)?.title(input, status ?? "other", resolve);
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
