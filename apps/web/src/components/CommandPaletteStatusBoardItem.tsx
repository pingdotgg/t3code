import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  formatThreadStatus,
  threadStatusDigest,
  threadStatusRowText,
  threadStatusState,
  type ThreadStatusState,
} from "@t3tools/shared/threadStatus";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDotIcon,
  ClipboardCopyIcon,
  GaugeIcon,
  HourglassIcon,
  LayoutGridIcon,
} from "lucide-react";

import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { useNowMinute } from "../hooks/useNowMinute";
import { useVisibleThreadShells } from "../state/entities";
import { buildThreadRouteParams } from "../threadRoutes";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import { quickPromptBroadcastTargets } from "./CommandPaletteQuickPromptItem";
import { toastManager } from "./ui/toast";

function stateIcon(state: ThreadStatusState, stalled: boolean) {
  if (stalled) return <CircleAlertIcon className={ITEM_ICON_CLASS} />;
  switch (state) {
    case "needs_you":
    case "failed":
      return <CircleAlertIcon className={ITEM_ICON_CLASS} />;
    case "working":
      return <CircleDotIcon className={ITEM_ICON_CLASS} />;
    case "waiting":
      return <HourglassIcon className={ITEM_ICON_CLASS} />;
    default:
      return <CircleCheckIcon className={ITEM_ICON_CLASS} />;
  }
}

function childrenByParent(threads: ReadonlyArray<EnvironmentThreadShell>) {
  const children = new Map<string, Array<EnvironmentThreadShell>>();
  for (const thread of threads) {
    if (thread.deletedAt !== null || thread.archivedAt !== null) continue;
    const key =
      thread.lineage.parentThreadId !== null && thread.lineage.relationshipToParent === "subagent"
        ? `${thread.environmentId}\u0000${thread.lineage.parentThreadId}`
        : thread.delegatedFrom != null
          ? `${thread.delegatedFrom.environmentId}\u0000${thread.delegatedFrom.threadId}`
          : null;
    if (key === null) continue;
    children.set(key, [...(children.get(key) ?? []), thread]);
  }
  return children;
}

function collectDescendants(
  rootKey: string,
  children: ReadonlyMap<string, ReadonlyArray<EnvironmentThreadShell>>,
): ReadonlyArray<EnvironmentThreadShell> {
  const seen = new Set<string>([rootKey]);
  const queue = [rootKey];
  const result: Array<EnvironmentThreadShell> = [];
  for (const current of queue) {
    for (const child of children.get(current) ?? []) {
      const childKey = `${child.environmentId}\u0000${child.id}`;
      if (seen.has(childKey)) continue;
      seen.add(childKey);
      result.push(child);
      queue.push(childKey);
    }
  }
  return result;
}

function liveShell(thread: EnvironmentThreadShell) {
  return thread.connectionPhase === undefined || thread.connectionPhase === "connected"
    ? thread.source
    : { ...thread.source, updatedAt: undefined };
}

function statusOf(
  thread: EnvironmentThreadShell,
  children: ReadonlyMap<string, ReadonlyArray<EnvironmentThreadShell>>,
  nowMs: number,
) {
  const descendants = collectDescendants(`${thread.environmentId}\u0000${thread.id}`, children);
  return threadStatusDigest({
    shell: liveShell(thread),
    children: descendants.map((child) => ({
      shell: liveShell(child),
      nowMs: toServerClock(child.environmentId, nowMs),
      hasRunningChildren: collectDescendants(
        `${child.environmentId}\u0000${child.id}`,
        children,
      ).some((grandchild) => {
        const state = threadStatusState(grandchild.source);
        return state === "working" || state === "waiting" || state === "needs_you";
      }),
    })),
    nowMs: toServerClock(thread.environmentId, nowMs),
  });
}

/**
 * Where every working chat is, from state T3 already holds: no message, no model turn. The
 * quick prompt broadcast stays one row below for when the agents' own words are wanted.
 */
export function useCommandPaletteStatusBoardItem(
  broadcast: CommandPaletteActionItem | null,
): CommandPaletteSubmenuItem {
  const gt = useGT();
  const navigate = useNavigate();
  const threads = useVisibleThreadShells();
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  // The same chats the broadcast would reach.
  const targets = quickPromptBroadcastTargets(threads, new Date(nowMs).toISOString());
  const children = childrenByParent(threads);
  const rows = targets.map((thread) => ({ thread, digest: statusOf(thread, children, nowMs) }));
  const hanging = rows.filter(({ digest }) => digest.stalled).length;

  const openBoard: CommandPaletteActionItem = {
    kind: "action",
    value: "action:status-board-open-board",
    searchTerms: ["fleet", "board", "kanban", "hanging", "boxes"],
    title: gt`Open fleet board`,
    description:
      hanging === 0
        ? gt`Every active thread on every connected box`
        : gt`${plural(
            { count: hanging },
            {
              one: part`${{ count: hanging }} working chat may be hanging`,
              other: part`${{ count: hanging }} working chats may be hanging`,
            },
          )}`,
    icon: <LayoutGridIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      await navigate({ to: "/board" });
    },
  };

  const copyAll: CommandPaletteActionItem = {
    kind: "action",
    value: "action:status-board-copy",
    searchTerms: ["copy", "status", "all"],
    title: gt`Copy all statuses`,
    icon: <ClipboardCopyIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      const text = rows.map(({ digest }) => formatThreadStatus(digest)).join("\n\n");
      try {
        await writeTextToClipboard(text);
        toastManager.add({ type: "success", title: gt`Copied statuses` });
      } catch {
        toastManager.add({ type: "error", title: gt`Could not copy statuses` });
      }
    },
  };

  return {
    kind: "submenu",
    value: "action:status-board",
    searchTerms: ["status", "where we at", "progress", "working", "board", "goal", "next"],
    title: gt`Status of working chats`,
    description:
      rows.length === 0
        ? gt`No chats are working right now`
        : gt`${plural(
            { count: rows.length },
            {
              one: part`${{ count: rows.length }} working chat`,
              other: part`${{ count: rows.length }} working chats`,
            },
          )}`,
    icon: <GaugeIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <GaugeIcon className={ADDON_ICON_CLASS} />,
    groups: [
      { value: "status-board-fleet", label: gt`Fleet board`, items: [openBoard] },
      {
        value: "status-board",
        label: gt`Working chats`,
        items: rows.map(({ thread, digest }) => {
          const rowText = threadStatusRowText(digest);
          const summary =
            digest.status !== null && digest.briefStale
              ? gt`${rowText} (out of date: the agent finished a turn without updating it)`
              : rowText;
          return {
            kind: "action" as const,
            value: `status:${thread.environmentId}:${thread.id}`,
            threadRef: scopeThreadRef(thread.environmentId, thread.id),
            title: thread.title,
            // A status wraps and clamps on its own line; beside the title it would be cut to one.
            ...(summary.length === 0 ? {} : { description: summary, descriptionBelow: true }),
            searchTerms: [thread.title, summary],
            icon: stateIcon(digest.state, digest.stalled),
            run: async () => {
              await navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
              });
            },
          };
        }),
      },
      {
        value: "status-board-actions",
        label: gt`Actions`,
        items: [
          ...(rows.length === 0 ? [] : [copyAll]),
          ...(broadcast === null
            ? []
            : [
                {
                  ...broadcast,
                  value: "action:status-board-broadcast",
                  title: gt`Send quick prompt anyway`,
                  searchTerms: [],
                },
              ]),
        ],
      },
    ],
  };
}
