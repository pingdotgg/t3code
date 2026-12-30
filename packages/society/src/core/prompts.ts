import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { SocietyAgent, SocietyProject } from "../protocol/index.ts";
import type { PromptModelVariables } from "./models.ts";
import type { PromptStore } from "./prompt-store.ts";

/**
 * Assembles an agent's instructions: the shared primer, the prompt for its kind (a project may
 * override its own, and a plan chat uses the plan prompt), generated agent facts, and the
 * shared memory tree when there is one to show.
 */

export interface PlanTodoFacts {
  readonly id: string;
  readonly state: string;
  readonly text: string;
  readonly project: string | null;
  readonly projectAgent: string | null;
}

export interface BuildInstructionsContext {
  readonly agent: SocietyAgent;
  readonly parentAddress: string | null;
  readonly project: SocietyProject | null;
  readonly cwd: string;
  readonly branch: string | null;
  readonly isWorktree: boolean;
  readonly hasProjectAgent: boolean;
  readonly fromTodo?: boolean | undefined;
  readonly planTodo?: PlanTodoFacts | null | undefined;
  readonly promptVariables: PromptModelVariables;
  readonly memoryView?: string | null | undefined;
}

export function buildAgentInstructions(
  promptStore: PromptStore,
  ctx: BuildInstructionsContext,
): string {
  const { agent } = ctx;
  const isPlan = Boolean(ctx.planTodo) || Boolean(agent.plan_todo_id);
  const primer = fillPlaceholders(promptStore.text("primer"), ctx);
  const kindPrompt = fillPlaceholdersOrOverride(promptStore, ctx, isPlan);
  const parts: string[] = [primer.trim(), kindPrompt.trim(), agentFacts(ctx, isPlan)];

  const memoryView = ctx.memoryView?.trim() ?? "";
  if (memoryView.length > 0 && (agent.kind === "master" || agent.kind === "project")) {
    parts.push(
      [
        "MEMORY TREE",
        memoryView,
        "",
        "Expand any `[m:<id>]` node losslessly with `memory_zoom(node_id)`, or search exact verbatim leaves with `memory_search(query)`.",
      ].join("\n"),
    );
  }

  return parts.filter((part) => part.length > 0).join("\n\n");
}

function fillPlaceholdersOrOverride(
  promptStore: PromptStore,
  ctx: BuildInstructionsContext,
  isPlan: boolean,
): string {
  if (isPlan) return fillPlaceholders(promptStore.text("plan"), ctx);
  if (ctx.agent.kind === "project") {
    const override = ctx.project?.project_prompt ?? null;
    if (override) {
      const base = ctx.project?.root_path ?? ctx.cwd;
      const path = NodePath.isAbsolute(override) ? override : NodePath.resolve(base, override);
      try {
        if (NodeFS.existsSync(path))
          return fillPlaceholders(NodeFS.readFileSync(path, "utf8"), ctx);
      } catch {
        // Fall through to the built-in project prompt when the override cannot be read.
      }
    }
  }
  return fillPlaceholders(promptStore.text(ctx.agent.kind), ctx);
}

function fillPlaceholders(text: string, ctx: BuildInstructionsContext): string {
  const vars = ctx.promptVariables;
  const values: Record<string, string> = {
    address: ctx.agent.address,
    "project name": ctx.project?.name ?? "no project",
    "repository path": ctx.project?.root_path ?? ctx.cwd,
    "owner address": ctx.parentAddress ?? "human",
    "master model": vars.masterModel,
    "project model": vars.projectModel,
    "specialist model": vars.specialistModel,
    "plan model": vars.planModel,
    "harnesses and models": vars.harnessesAndModels,
  };
  // An empty harnesses passage takes its own paragraph with it.
  const harnesses = vars.harnessesAndModels.trim();
  const withoutEmptyHarnesses = harnesses
    ? text
    : text.replace(/^\{harnesses and models\}\n\n?/m, "");
  return withoutEmptyHarnesses.replace(
    /\{([a-z][a-z ]*)\}/g,
    (match, key: string) => values[key] ?? match,
  );
}

function agentFacts(ctx: BuildInstructionsContext, isPlan: boolean): string {
  const { agent, parentAddress, project, cwd, branch, isWorktree, hasProjectAgent } = ctx;
  const lines = [
    "AGENT FACTS",
    `- Address: ${agent.address}`,
    `- Kind: ${agent.kind}`,
    `- Parent: ${parentAddress ?? "none"}`,
    `- Project: ${project ? `${project.name} (${project.slug})` : "none"}`,
  ];

  if (isPlan) {
    lines.push("- You talk with: the user (human)");
  } else if (agent.kind === "specialist" && !parentAddress) {
    lines.push(
      "- Assigned by: the user (human), directly. No agent assigned this task and none is told when you go idle: the user reads your chat. Where your prompt says to ask or report to the agent that assigned you, that is the user.",
    );
  }
  if (project) lines.push(`- Project folder: ${project.root_path}`);
  lines.push(`- Working folder: ${cwd}`);
  lines.push(`- Workspace: ${isWorktree ? "worktree" : "root"}`);
  if (branch) lines.push(`- Branch: ${branch}`);

  if (isPlan) {
    const planTodo = ctx.planTodo ?? null;
    if (planTodo) lines.push(...planLines(planTodo));
    else lines.push(`- Plan chat for the to-do: ${agent.plan_todo_id ?? "unknown"}`);
    return lines.join("\n");
  }

  if (project && agent.kind !== "project" && !hasProjectAgent) {
    lines.push(
      "- Project agent: none. This project has no project agent; whatever your prompt says about one does not apply here.",
    );
  }
  const merging = mergeSentence(ctx);
  if (merging) lines.push(`- Merging: ${merging}`);
  return lines.join("\n");
}

function planLines(planTodo: PlanTodoFacts): string[] {
  return [
    `- Plan chat for the to-do: ${planTodo.id} (state: ${planTodo.state}; project: ${planTodo.project ?? "none"})`,
    planTodo.project
      ? `- Project agent: ${planTodo.projectAgent ?? "none"}`
      : "- Project agent: none. The master (`master`) routes to-dos with no project",
    "- The to-do as it was when this chat opened (list_todos has it as it is now):",
    `<todo id="${planTodo.id}">`,
    planTodo.text,
    "</todo>",
  ];
}

function mergeSentence(ctx: BuildInstructionsContext): string | null {
  const { agent, project, parentAddress, hasProjectAgent, fromTodo } = ctx;
  if (!project) return null;
  const byHuman = project.merge_by === "human";
  if (agent.kind === "project") {
    return byHuman
      ? "The project has merge_by: human. Its default for ordinary PR review is that you review and the user merges."
      : "The default for ordinary PR review is merge_by: project-agent. You review and merge task pull requests.";
  }
  if (agent.kind === "specialist" && !hasProjectAgent) {
    return `This project has no project agent. In ordinary PR review, ${parentAddress ?? "the user"} reviews your pull request and decides who merges it.`;
  }
  if (agent.kind === "specialist" && !parentAddress && fromTodo) {
    return `The user started this task from a to-do. For ordinary PR review, send your open pull request to the project agent (\`${project.slug}\`) with \`send\` for review and merge.`;
  }
  if (agent.kind === "specialist" && !parentAddress) {
    return "The user started this task directly. In ordinary PR review, the user reviews your pull request and decides who merges it. The project agent reviews it if asked.";
  }
  if (agent.kind === "specialist") {
    return byHuman
      ? "The default for ordinary PR review is merge_by: human. The project agent reviews, and the user merges."
      : "The default for ordinary PR review is merge_by: project-agent. The project agent reviews and merges your pull request.";
  }
  return null;
}
