import { msg, type M } from "gt-i18n";

import { ThreadRow, type ThreadSnapshot } from "../../domain/thread/timeline.ts";

// apps/web MessagesTimeline's list header: a side chat or subagent opens on a divider naming
// its parent. Cached per rows array, so the timeline's layout cache keeps hitting.
const parentLinkRows = new WeakMap<
  ReadonlyArray<ThreadRow>,
  { readonly title: string; readonly rows: ReadonlyArray<ThreadRow> }
>();

/** The rows with the divider naming the thread's parent, for a side chat or subagent. */
export function withParentLink(
  snapshot: ThreadSnapshot,
  parentTitle: string | null,
  m: M,
): ReadonlyArray<ThreadRow> {
  const { parentLink, parentThreadId } = snapshot.meta;
  if (parentLink === null || parentThreadId === null || parentTitle === null) return snapshot.rows;
  const hit = parentLinkRows.get(snapshot.rows);
  if (hit !== undefined && hit.title === parentTitle) return hit.rows;
  const sideChat = parentLink === "sideChat";
  const rows = [
    ThreadRow.Divider({
      id: `parent-link:${parentThreadId}`,
      foldId: null,
      label: sideChat
        ? m(
            msg({
              context: "divider label; the parent thread title follows as a link",
            })`Context from`,
          )
        : m(
            msg({
              context: "divider label; the parent thread title follows as a link",
            })`Subagent of`,
          ),
      detail: parentTitle,
      icon: sideChat ? "sideChat" : "bot",
      threadId: parentThreadId,
      actionLabel: m(msg("Open parent thread")),
    }),
    ...snapshot.rows,
  ];
  parentLinkRows.set(snapshot.rows, { title: parentTitle, rows });
  return rows;
}
