import { foldLatinLowercase } from "@t3tools/shared/path";
import {
  displayedPlanMarkdown,
  planCodeFenceOpenAfterLine,
  proposedPlanTitle,
  proposedPlanTitleMarkdown,
} from "@t3tools/shared/proposedPlanText";
import type { ThreadStructureTurnItem } from "@t3tools/client-runtime/state/shell";
import { isCompactionCommandMessage } from "@t3tools/contracts/orchestrationV2";
import { mSource, msg } from "gt-react";
import type { MessageId, PlanId, RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInteractionMode } from "@t3tools/contracts/providerPolicy";

import type { MessageResolver } from "./i18n/messages";
import type { TimelineEntry } from "./session-logic";
import { delegationPrompt } from "./components/chat/composerTaskCommand";

export function buildCollapsedProposedPlanPreviewMarkdown(
  planMarkdown: string,
  options?: {
    maxLines?: number;
  },
  resolve: MessageResolver = mSource,
): string {
  const maxLines = options?.maxLines ?? 8;
  const { markdown, separatorLine } = displayedPlanMarkdown(planMarkdown);
  const lines = markdown.split(/\r?\n/);
  const previewLines: string[] = [];
  let visibleLineCount = 0;
  let hasMoreContent = false;

  for (const [index, line] of lines.entries()) {
    const isVisibleLine = index !== separatorLine && line.trim().length > 0;
    if (isVisibleLine && visibleLineCount >= maxLines) {
      hasMoreContent = true;
      break;
    }
    previewLines.push(line);
    if (isVisibleLine) {
      visibleLineCount += 1;
    }
  }

  while (previewLines.length > 0 && previewLines.at(-1)?.trim().length === 0) {
    previewLines.pop();
  }

  if (previewLines.length === 0) {
    return proposedPlanTitleMarkdown(planMarkdown) ?? resolve(msg("Plan preview unavailable."));
  }

  if (hasMoreContent) {
    if (previewLines.some((line) => line.includes("```") || line.includes("~~~"))) {
      const closingFence = planCodeFenceOpenAfterLine(markdown, previewLines.length - 1);
      if (closingFence !== null) previewLines.push(closingFence);
    }
    previewLines.push("", "...");
  }

  return previewLines.join("\n");
}

// Leaves room for ".md" and a browser's " (1)" within a 255-byte file name limit.
const MAX_PLAN_FILE_SEGMENT_BYTES = 240;

function truncateUtf8(input: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of input) {
    const codePoint = char.codePointAt(0) ?? 0;
    bytes += codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
    if (bytes > maxBytes) break;
    end += char.length;
  }
  return input.slice(0, end);
}

function sanitizePlanFileSegment(input: string): string {
  const slug = foldLatinLowercase(input)
    .replace(/[`'‘’".,!?()[\]{}\p{Cf}\p{Me}\p{Variation_Selector}]+/gu, "")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+/, "");
  const sanitized = truncateUtf8(slug, MAX_PLAN_FILE_SEGMENT_BYTES).replace(/-+$/, "");
  // Windows reserves device names even when followed by .md.
  if (/^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])$/.test(sanitized)) return `${sanitized}-plan`;
  return sanitized.length > 0 ? sanitized : "plan";
}

const planPrefix = "PLEASE IMPLEMENT THIS PLAN:\n";
const workerPrefix =
  "Implement this plan directly in this thread without delegating this turn.\n\n" + planPrefix;
const orchestratorPrefix = delegationPrompt("orchestrate", planPrefix);

export type PlanReplyAction = "orchestrator" | "worker" | "rethink";

export function planImplementationPrompt(
  role: Exclude<PlanReplyAction, "rethink">,
  markdown: string,
  commands: ReadonlyArray<{ readonly name: string }>,
): string {
  if (role === "worker") return workerPrefix + markdown;
  const swarm = commands.find((command) => command.name.toLowerCase() === "swarm");
  return (swarm ? `/${swarm.name} ${planPrefix}` : orchestratorPrefix) + markdown;
}

export function isPlanImplementationPrompt(text: string): boolean {
  return (
    text.startsWith(workerPrefix) ||
    text.startsWith(orchestratorPrefix) ||
    text.replace(/^\/swarm /i, "").startsWith(planPrefix)
  );
}

export interface PlanReply {
  readonly rowId: string;
  readonly markdown: string;
  readonly planId?: PlanId;
}

const RECOVERABLE_TRAILING_RUN_STATUSES = new Set([
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

interface CompactionCheckMessage {
  readonly id: MessageId;
  readonly runId: RunId | null;
  readonly role: string;
  readonly text: string;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
  readonly delegatedCompletion?: unknown;
}

function isCompactionOnlyRun(input: {
  readonly run: OrchestrationV2Run;
  readonly plans: ReadonlyArray<{
    readonly runId: RunId | null;
  }>;
  readonly turnItems: ReadonlyArray<ThreadStructureTurnItem>;
  readonly messages: ReadonlyArray<CompactionCheckMessage>;
}): boolean {
  if (input.plans.some((plan) => plan.runId === input.run.id)) {
    return false;
  }
  let hasCompactionEvidence = false;
  for (const item of input.turnItems) {
    if (item.runId !== input.run.id) continue;
    if (item.type === "compaction") {
      hasCompactionEvidence = true;
      continue;
    }
    if (item.type === "user_message") {
      if (!isCompactionCommandMessage({ role: "user", ...item })) {
        return false;
      }
      hasCompactionEvidence = true;
      continue;
    }
    if (item.type === "assistant_message") {
      if ("text" in item && typeof item.text === "string" && item.text.trim().length === 0) {
        continue;
      }
      return false;
    }
    if (item.type === "checkpoint" || item.type === "system_notice") {
      continue;
    }
    return false;
  }
  for (const message of input.messages) {
    if (message.runId !== input.run.id && message.id !== input.run.userMessageId) {
      continue;
    }
    if (message.role === "user") {
      if (!isCompactionCommandMessage(message)) return false;
      hasCompactionEvidence = true;
      continue;
    }
    if (message.role === "assistant" && message.text.trim().length > 0) {
      return false;
    }
  }
  return hasCompactionEvidence;
}

function isDelegatedCompletionWakeRun(input: {
  readonly run: OrchestrationV2Run;
  readonly messages: ReadonlyArray<CompactionCheckMessage>;
}): boolean {
  return input.messages.some(
    (message) =>
      (message.id === input.run.userMessageId || message.runId === input.run.id) &&
      message.role === "user" &&
      message.delegatedCompletion !== undefined,
  );
}

/**
 * Resolves the completed run whose plan can still be accepted or rethought.
 * Trailing delegated, recoverable, or compaction-only runs do not hide an
 * earlier completed plan, and an active formal proposed plan stays actionable
 * even if interactionMode switched out of Plan.
 */
export function resolveActionablePlanRun(input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly plans: ReadonlyArray<{
    readonly kind: string;
    readonly status: string;
    readonly runId: RunId | null;
  }>;
  readonly turnItems?: ReadonlyArray<ThreadStructureTurnItem>;
  readonly messages?: ReadonlyArray<CompactionCheckMessage>;
  readonly interactionMode: ProviderInteractionMode | null | undefined;
}): OrchestrationV2Run | undefined {
  const turnItems = input.turnItems ?? [];
  const messages = input.messages ?? [];
  let latestCompleted: OrchestrationV2Run | undefined;
  for (let index = input.runs.length - 1; index >= 0; index--) {
    const run = input.runs[index]!;
    if (run.status === "completed") {
      if (isCompactionOnlyRun({ run, plans: input.plans, turnItems, messages })) {
        continue;
      }
      const hasOwnPlan = input.plans.some((plan) => plan.runId === run.id);
      const hasOtherActiveProposedPlan = input.plans.some(
        (plan) =>
          plan.kind === "proposed_plan" &&
          plan.status === "active" &&
          plan.runId !== null &&
          plan.runId !== run.id,
      );
      if (
        isDelegatedCompletionWakeRun({ run, messages }) &&
        !hasOwnPlan &&
        hasOtherActiveProposedPlan
      ) {
        continue;
      }
      if (run.delegatedCompletion?.delivery != null) return undefined;
      latestCompleted = run;
      break;
    }
    if (RECOVERABLE_TRAILING_RUN_STATUSES.has(run.status)) {
      continue;
    }
    return undefined;
  }
  if (!latestCompleted) return undefined;
  if (input.interactionMode === "plan") {
    return latestCompleted;
  }
  return input.plans.some(
    (plan) =>
      plan.kind === "proposed_plan" &&
      plan.status === "active" &&
      plan.runId === latestCompleted.id,
  )
    ? latestCompleted
    : undefined;
}

export function findPlanReply(
  entries: ReadonlyArray<TimelineEntry>,
  runId: RunId,
  attempt: OrchestrationV2RunAttempt | undefined,
): PlanReply | null {
  const proposal = entries.findLast(
    (entry) =>
      entry.kind === "proposed-plan" &&
      entry.proposedPlan.runId === runId &&
      entry.projectedItem?.visibility === "local" &&
      (!attempt || entry.attempt?.id === attempt.id),
  );
  if (proposal?.kind === "proposed-plan") {
    const plan = proposal.proposedPlan;
    const item = proposal.projectedItem?.item;
    return item?.type === "proposed_plan" &&
      item.status === "completed" &&
      !item.streaming &&
      plan.status === "active" &&
      plan.planMarkdown.trim()
      ? { rowId: proposal.id, markdown: plan.planMarkdown, planId: plan.id }
      : null;
  }
  if (attempt?.startedModes?.interactionMode !== "plan" || attempt.status !== "completed")
    return null;
  let fallback: PlanReply | null = null;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (
      entry.kind !== "message" ||
      entry.attempt?.id !== attempt.id ||
      entry.projectedItem?.visibility !== "local"
    )
      continue;
    const item = entry.projectedItem.item;
    if (
      item.type === "assistant_message" &&
      item.runId === runId &&
      item.status === "completed" &&
      !item.streaming &&
      item.delivery !== "async" &&
      (item.providerThreadId === null || item.providerThreadId === attempt.providerThreadId) &&
      entry.message.text.trim().length > 0
    ) {
      if (item.phase === "final_answer") return { rowId: entry.id, markdown: entry.message.text };
      if (item.phase === undefined) fallback ??= { rowId: entry.id, markdown: entry.message.text };
    }
  }
  return fallback;
}

export function buildProposedPlanMarkdownFilename(planMarkdown: string): string {
  const title = proposedPlanTitle(planMarkdown);
  return `${sanitizePlanFileSegment(title ?? "plan")}.md`;
}

export function normalizePlanMarkdownForExport(planMarkdown: string): string {
  return `${planMarkdown.trimEnd()}\n`;
}

export function downloadPlanAsTextFile(filename: string, contents: string): void {
  const blob = new Blob([contents], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 0);
}
