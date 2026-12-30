// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  DesktopNotchIslandChat,
  DesktopNotchIslandChatCommand,
  DesktopNotchIslandRow,
  DesktopNotchIslandSnapshot,
} from "@t3tools/contracts/ipc";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { dynamicToolTitle } from "@t3tools/shared/toolActivityCopy";
import { msg, type M } from "gt-i18n";
import { turnItemOutputText } from "./work-log/itemDetail.ts";
import { resolveWorkEntryToolPresentation } from "./work-log/presentation.ts";
import { scopedThreadKey, scopeThreadRef } from "./environment/scoped.ts";
import { threadKey } from "./state/entities.ts";
import { visibilityParentKey } from "./state/threadTagFilter.ts";
import type { EnvironmentThreadShell, EnvironmentProject } from "./state/models.ts";
import { effectiveSnoozed } from "./state/threadSettled.ts";
import { resolveThreadListRowStatus, hasUnseenCompletion } from "./state/threadStatus.ts";
import {
  approvalTextParts,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
} from "./state/threadRequests.ts";
import {
  buildPendingUserInputAnswers,
  normalizeSelectedOptionValues,
  resolvePendingUserInputAnswer,
} from "./state/pendingUserInput.ts";

type RowState = DesktopNotchIslandRow["state"];

export function sonyIslandEnvironment(
  selected: EnvironmentId | null,
  local: EnvironmentId | null,
  live: ReadonlySet<EnvironmentId>,
) {
  if (selected && live.has(selected)) return selected;
  return local && live.has(local) ? local : null;
}

function rowState(thread: EnvironmentThreadShell): RowState {
  // The sidebar rolls these up. The notch shows the actual child that needs attention.
  const status = resolveThreadListRowStatus(
    thread.pendingSubagentRequest || thread.remoteWorking
      ? { ...thread, pendingSubagentRequest: null, remoteWorking: false }
      : thread,
  );
  switch (status) {
    case "approval":
      return "approval";
    case "input":
    case "action":
    case "request":
      return "input";
    case "working":
    case "preparing":
    case "waiting":
      return "working";
    case "limited":
      return "idle";
    case "failed":
      return "failed";
    case "ready":
      return thread.hasActionableProposedPlan
        ? "plan"
        : hasUnseenCompletion(thread)
          ? "done"
          : "idle";
    default:
      return "idle";
  }
}

interface IslandThread {
  thread: EnvironmentThreadShell;
  state: RowState;
  lead: RowState;
  updatedAt: string;
  activeDescendants: number;
  children: IslandThread[];
}

const rank = { approval: 0, input: 0, plan: 0, working: 1, failed: 2, done: 3, idle: 4 };
const maxSubagents = 24;

function compareWork(a: IslandThread, b: IslandThread) {
  return rank[a.lead] - rank[b.lead] || b.updatedAt.localeCompare(a.updatedAt);
}

interface IslandVisibility {
  readonly now: string;
  readonly liveEnvironmentIds: ReadonlySet<EnvironmentThreadShell["environmentId"]>;
}

function islandFamilies(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  visibility: IslandVisibility,
) {
  const byKey = new Map<string, IslandThread>();
  for (const thread of threads) {
    if (
      thread.archivedAt ||
      thread.deletedAt ||
      thread.settledOverride === "settled" ||
      !visibility.liveEnvironmentIds.has(thread.environmentId) ||
      effectiveSnoozed(thread, visibility)
    )
      continue;
    const state = rowState(thread);
    byKey.set(threadKey(scopeThreadRef(thread.environmentId, thread.id)), {
      thread,
      state,
      lead: state,
      updatedAt: thread.updatedAt,
      activeDescendants: 0,
      children: [],
    });
  }
  const roots: IslandThread[] = [];
  for (const node of byKey.values()) {
    const { environmentId, lineage, delegatedFrom } = node.thread;
    const parentKey = visibilityParentKey(environmentId, {
      lineage,
      ...(delegatedFrom ? { delegatedFrom } : {}),
    });
    // A child of a hidden thread must not take its parent's slot as a new root.
    if (parentKey === null) roots.push(node);
    else byKey.get(parentKey)?.children.push(node);
  }
  // Walk only reachable branches, children first when rolling up. A cycle has no root.
  const ordered = [...roots];
  for (const node of ordered) {
    for (const child of node.children) ordered.push(child);
  }
  for (const node of ordered.reverse()) {
    if (!node.children.length) continue;
    for (const child of node.children) {
      if (child.lead !== "idle") node.activeDescendants += 1 + child.activeDescendants;
    }
    const first = node.children.sort(compareWork)[0];
    if (first && compareWork(first, node) < 0) {
      node.lead = first.lead;
      node.updatedAt = first.updatedAt;
    }
  }
  return roots;
}

export function buildNotchIslandSnapshot(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  projects: ReadonlyArray<EnvironmentProject>,
  visibility: IslandVisibility,
): DesktopNotchIslandSnapshot {
  const counts = { needsYou: 0, working: 0, failed: 0, done: 0 };
  const top: IslandThread[] = [];
  for (const root of islandFamilies(threads, visibility)) {
    const state = root.lead;
    if (state === "idle") continue;
    const group =
      state === "working" || state === "done" || state === "failed" ? state : "needsYou";
    counts[group]++;
    const index = top.findIndex((entry) => compareWork(root, entry) < 0);
    if (index === -1 && top.length === 4) continue;
    top.splice(index === -1 ? top.length : index, 0, root);
    if (top.length > 4) top.pop();
  }
  const row = ({ thread, state }: IslandThread) => ({
    threadId: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    ...(thread.source.pendingRuntimeRequest
      ? { attentionId: thread.source.pendingRuntimeRequest.id }
      : {}),
    title: thread.title.slice(0, 240),
    project:
      projects
        .find((p) => p.environmentId === thread.environmentId && p.id === thread.projectId)
        ?.title.slice(0, 120) ?? null,
    state,
  });
  const familyRow = (root: IslandThread): DesktopNotchIslandRow => {
    const first = root.children[0];
    if (!first) return row(root);
    const subagents: Array<NonNullable<DesktopNotchIslandRow["subagents"]>[number]> = [];
    // History on one branch must not crowd a working sibling out of the snapshot.
    let idleSlots = maxSubagents - root.activeDescendants;
    let hasMoreSubagents = false;
    function append(parent: IslandThread, depth: number) {
      for (const child of parent.children) {
        if (subagents.length >= maxSubagents || (child.lead === "idle" && idleSlots <= 0)) {
          hasMoreSubagents = true;
          break;
        }
        if (child.lead === "idle") idleSlots--;
        subagents.push({ ...row(child), depth });
        append(child, depth + 1);
      }
    }
    append(root, 1);
    return { ...row(root), subagentState: first.lead, subagents, hasMoreSubagents };
  };
  return {
    ...counts,
    lead: counts.needsYou
      ? "needs-you"
      : counts.working
        ? "working"
        : counts.failed
          ? "failed"
          : counts.done
            ? "finished"
            : "idle",
    count: counts.needsYou || counts.working || counts.failed || counts.done,
    rows: top.map(familyRow),
  };
}

const toolSymbols = new Map<string, string>([
  ["repository", "books.vertical"],
  ["file-text", "doc.text"],
  ["search", "magnifyingglass"],
  ["code-search", "chevron.left.forwardslash.chevron.right"],
  ["git-commit", "circle.and.line.horizontal"],
  ["issue", "exclamationmark.circle"],
  ["comments", "bubble.left.and.bubble.right"],
  ["pull-request", "arrow.triangle.branch"],
  ["globe", "globe"],
  ["browser", "safari"],
  ["device", "iphone"],
  ["t3-code", "terminal"],
]);

export function islandItems(
  visible: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  open: ReadonlySet<string>,
  m: M,
  working: boolean,
): DesktopNotchIslandChat["items"] {
  const result: Array<DesktopNotchIslandChat["items"][number]> = [];
  for (const { item, position } of visible.slice(-40)) {
    const id = String(position);
    switch (item.type) {
      case "user_message":
      case "assistant_message":
        result.push({
          id,
          kind: item.type === "user_message" ? "user" : "assistant",
          text: item.text.slice(-1400),
        });
        break;
      case "proposed_plan":
        result.push({ id, kind: "assistant", text: item.markdown.slice(-1400) });
        break;
      case "dynamic_tool":
      case "web_search":
      case "file_search":
      case "command_execution":
      case "file_change": {
        let text: string;
        let icon: string;
        switch (item.type) {
          case "command_execution":
            icon = "terminal";
            text = item.input;
            break;
          case "file_change":
            icon = "doc.text";
            text = item.fileName;
            break;
          case "web_search":
            icon = "globe";
            text = item.patterns?.join(", ") || item.title || m(msg("Searched the web"));
            break;
          case "file_search":
            icon = "magnifyingglass";
            text = item.pattern || item.title || m(msg("Searched files"));
            break;
          case "dynamic_tool": {
            const label =
              dynamicToolTitle(item.toolName, item.input, item.title, m) ||
              item.toolName ||
              m(msg("Tool call"));
            const presentation = resolveWorkEntryToolPresentation(
              {
                label,
                itemType: "dynamic_tool",
                toolData: { toolName: item.toolName, input: item.input, output: item.output },
              },
              item.completedAt ? "completed" : "inProgress",
              m,
            );
            icon = toolSymbols.get(presentation?.icon ?? "") ?? "wrench.and.screwdriver";
            text = presentation?.displayName ?? label;
            break;
          }
        }
        const detail = item.type === "file_change" ? item.diffStr : turnItemOutputText(item, false);
        result.push({
          id,
          kind: "tool",
          icon,
          ...(working && item.status === "running" ? { shimmer: true } : {}),
          text: text.slice(0, 240),
          ...(detail ? { open: open.has(id) } : {}),
        });
        if (detail && open.has(id))
          result.push({ id: id + "-detail", kind: "detail", text: detail.slice(-1400) });
        break;
      }
    }
  }
  return result.slice(-24);
}

// Mirror only complete option cards. Text drafts and rich previews need the full chat.
export function islandUserInput(
  request: ThreadPendingUserInput | undefined,
): DesktopNotchIslandChat["userInput"] {
  if (!request || request.responseCapability === "not_resumable") return null;
  const { questions, requestId } = request;
  if (questions.length === 0 || questions.length > 8) return null;
  const ids = new Set<string>();
  const result = [];
  let remaining = 12000;
  for (const question of questions) {
    const { id, options, multiSelect } = question;
    if (
      ids.has(id) ||
      question.initialAnswer !== undefined ||
      !options.length ||
      options.length > 32 ||
      options.some((option) => option.preview)
    )
      return null;
    ids.add(id);
    remaining -= id.length + question.question.length;
    const choices = options.map(({ label, description, value }) => ({
      label,
      description,
      value: value ?? label.trim(),
    }));
    for (const choice of choices) {
      remaining -= choice.label.length + choice.description.length + choice.value.length;
    }
    if (remaining < 0 || new Set(choices.map((choice) => choice.value)).size !== choices.length)
      return null;
    result.push({
      id,
      question: question.question,
      multiSelect,
      allowsEmpty:
        question.required === false || resolvePendingUserInputAnswer(question, {}) !== null,
      minSelections: multiSelect ? (question.minSelections ?? 1) : 1,
      options: choices,
    });
  }
  return { requestId, questions: result };
}

export function islandAnswer(
  request: ThreadPendingUserInput | undefined,
  command: Extract<DesktopNotchIslandChatCommand, { type: "answer" }>,
) {
  if (!request || command.requestId !== request.requestId || !islandUserInput(request)) return null;
  if (command.selections.length !== request.questions.length) return null;
  const drafts = [];
  for (const [index, question] of request.questions.entries()) {
    const selection = command.selections[index];
    if (!selection || selection.questionId !== question.id) return null;
    const values = normalizeSelectedOptionValues(question, selection.values);
    if (
      values.length !== selection.values.length ||
      values.some((value, i) => value !== selection.values[i]) ||
      (!question.multiSelect && values.length > 1) ||
      (values.length > 0 && values.length < (question.minSelections ?? 1))
    )
      return null;
    drafts.push([question.id, { selectedOptionValues: values }] as const);
  }
  const answers = buildPendingUserInputAnswers(request.questions, Object.fromEntries(drafts));
  return answers && { requestId: request.requestId, answers };
}

// Leave decisions with special options or details too large for the card in the full chat.
export function islandApproval(
  request: ThreadPendingApproval | undefined,
): DesktopNotchIslandChat["approval"] {
  if (
    !request ||
    request.responseCapability !== "live" ||
    request.pushHooks ||
    request.fullAccessOverride ||
    request.options?.length ||
    !request.detail
  )
    return null;
  const detail = [request.appName, request.reason, request.detail].filter(Boolean).join("\n");
  if (detail.length > 4000) return null;
  return {
    requestId: request.requestId,
    summary: request.requestKind,
    detail: approvalTextParts(detail)
      .parts.map((p) => p.text)
      .join(""),
  };
}
