import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  formatThreadStatus,
  threadStatusDigest,
  threadStatusRowText,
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

function stateIcon(state: ThreadStatusState) {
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
    const parent = thread.lineage.parentThreadId;
    if (parent === null || thread.deletedAt !== null) continue;
    const key = `${thread.environmentId}\u0000${parent}`;
    children.set(key, [...(children.get(key) ?? []), thread]);
  }
  return children;
}

function statusOf(
  thread: EnvironmentThreadShell,
  children: ReadonlyMap<string, ReadonlyArray<EnvironmentThreadShell>>,
  nowMs: number,
) {
  return threadStatusDigest({
    shell: thread.source,
    children: (children.get(`${thread.environmentId}\u0000${thread.id}`) ?? []).map((child) => ({
      shell: child.source,
    })),
    nowMs,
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
            icon: stateIcon(digest.state),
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
