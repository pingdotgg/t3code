import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadWidget, ThreadWidgetNotification } from "@t3tools/contracts/threadWidget";
import { type McpAppReference, readMcpAppReference } from "@t3tools/shared/mcpApp";
import type { T3ThreadInfo } from "@t3tools/shared/mcpAppHostApi";
import * as Schema from "effect/Schema";

import { scopedThreadKey, scopeThreadRef } from "../environment/index.ts";
import { resolveThreadListStatus } from "../state/threadStatus.ts";

export interface WidgetPin extends Omit<ThreadWidget, "app"> {
  readonly app: McpAppReference;
}

/** How this person likes each widget on this phone, by id. The rest about it is on the server. */
export const WidgetPhonePreferences = Schema.Record(
  Schema.String,
  Schema.Struct({
    muted: Schema.optionalKey(Schema.Boolean),
    /** Off unless chosen: a phone pays for every app it keeps running. */
    background: Schema.optionalKey(Schema.Boolean),
  }),
);
export type WidgetPhonePreferences = typeof WidgetPhonePreferences.Type;

export const toWidgetPins = (widgets: ReadonlyArray<ThreadWidget>): ReadonlyArray<WidgetPin> =>
  widgets.flatMap((widget) => {
    const app = readMcpAppReference(widget.app);
    return app === undefined ? [] : [{ ...widget, app }];
  });

export const widgetKey = (ref: ScopedThreadRef, pinId: string) =>
  `${scopedThreadKey(ref)}|${pinId}`;

export const unreadNotifications = (pin: Pick<WidgetPin, "notifications">) =>
  pin.notifications.filter((entry) => !entry.read);

/** Where a widget's messages go: the thread picked for it, or the one it is pinned to. */
export const widgetThreadRef = (threadRef: ScopedThreadRef, pin: WidgetPin): ScopedThreadRef =>
  pin.linkedThreadId === undefined
    ? threadRef
    : scopeThreadRef(threadRef.environmentId, pin.linkedThreadId);

/** Drawn when the widget has no icon. */
export const widgetInitials = (name: string) =>
  name
    .split(/[-_\s]+/)
    .map((word) => word[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

/** The first name of a widget pinned from an MCP server's app: `job-tracker` is "Job Tracker". */
export const widgetNameForServer = (server: string) =>
  server
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join(" ")
    .slice(0, 40);

export const widgetThreadInfo = (
  shell: Pick<OrchestrationV2ThreadShell, "title"> & Parameters<typeof resolveThreadListStatus>[0],
): T3ThreadInfo => {
  const status = resolveThreadListStatus(shell);
  return {
    title: shell.title,
    status:
      status === "preparing" || status === "working" || status === "waiting"
        ? "working"
        : status === "approval" || status === "input" || status === "action" || status === "request"
          ? "needs-you"
          : "idle",
  };
};

/** Tells what arrived since the last call. The first call only takes note of what is there. */
export function makeWidgetNewsReader() {
  let seen: ReadonlySet<string> | null = null;
  return (pin: WidgetPin): ReadonlyArray<ThreadWidgetNotification> => {
    const known = seen;
    const unread = unreadNotifications(pin);
    seen = new Set(unread.map((entry) => `${entry.id}:${entry.at}`));
    return known === null ? [] : unread.filter((entry) => !known.has(`${entry.id}:${entry.at}`));
  };
}

const POPUPS_PER_WINDOW = 3;
const POPUP_WINDOW_MS = 10_000;
const recentPopups = new Map<string, ReadonlyArray<number>>();

/** Takes one of the widget's pop-ups. A widget that sends many at once only adds to its icon. */
export function takeWidgetPopup(pinId: string, now: number): boolean {
  const popups = (recentPopups.get(pinId) ?? []).filter((at) => now - at < POPUP_WINDOW_MS);
  if (popups.length >= POPUPS_PER_WINDOW) return false;
  recentPopups.set(pinId, [...popups, now]);
  return true;
}

const plainLine = (markdown: string) =>
  markdown
    .slice(0, 600)
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** The agent's last reply as one line of plain words; empty once the user has answered it. */
export const widgetThreadReply = (items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>) => {
  const last = items.findLast(
    ({ item }) => item.type === "assistant_message" || item.type === "user_message",
  )?.item;
  return last?.type === "assistant_message" ? plainLine(last.text) : "";
};
