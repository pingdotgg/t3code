// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import type {
  DesktopNotchIslandChat,
  DesktopNotchIslandRow,
  DesktopNotchIslandSnapshot,
} from "@t3tools/contracts/ipc";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { scopedThreadKey, scopeThreadRef } from "./environment/scoped.ts";
import type { EnvironmentThreadShell, EnvironmentProject } from "./state/models.ts";
import { resolveThreadListRowStatus, hasUnseenCompletion } from "./state/threadStatus.ts";
import { approvalTextParts, type ThreadPendingApproval } from "./state/threadRequests.ts";

function rowState(thread: EnvironmentThreadShell): DesktopNotchIslandRow["state"] | null {
  if (thread.archivedAt || thread.deletedAt) return null;
  const status = resolveThreadListRowStatus(thread);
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
    case "failed":
      return "failed";
    case "ready":
      return thread.hasActionableProposedPlan
        ? "plan"
        : hasUnseenCompletion(thread)
          ? "done"
          : null;
    default:
      return null;
  }
}

export function buildNotchIslandSnapshot(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  projects: ReadonlyArray<EnvironmentProject>,
): DesktopNotchIslandSnapshot {
  const counts = { needsYou: 0, working: 0, failed: 0, done: 0 };
  const top: Array<{
    thread: EnvironmentThreadShell;
    state: DesktopNotchIslandRow["state"];
    rank: number;
  }> = [];
  for (const thread of threads) {
    const state = rowState(thread);
    if (!state) continue;
    const group =
      state === "working" || state === "done" || state === "failed" ? state : "needsYou";
    counts[group]++;
    const rank = group === "needsYou" ? 0 : group === "working" ? 1 : group === "failed" ? 2 : 3;
    const index = top.findIndex(
      (entry) =>
        entry.rank > rank || (entry.rank === rank && thread.updatedAt > entry.thread.updatedAt),
    );
    if (index === -1 && top.length === 4) continue;
    top.splice(index === -1 ? top.length : index, 0, { thread, state, rank });
    if (top.length > 4) top.pop();
  }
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
    rows: top.map(({ thread, state }) => ({
      threadId: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      title: thread.title.slice(0, 240),
      project:
        projects
          .find((p) => p.environmentId === thread.environmentId && p.id === thread.projectId)
          ?.title.slice(0, 120) ?? null,
      state,
    })),
  };
}

export function islandItems(
  visible: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  open: ReadonlySet<string>,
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
      case "command_execution":
      case "file_change": {
        const text = item.type === "command_execution" ? item.input : item.fileName;
        const detail = item.type === "command_execution" ? item.output : item.diffStr;
        result.push({
          id,
          kind: "tool",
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
