import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { WIDGET_COPY } from "@t3tools/client-runtime/thread-widgets/copy";
import {
  unreadNotifications,
  widgetKey,
  widgetNameForServer,
} from "@t3tools/client-runtime/thread-widgets/pins";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadWidget } from "@t3tools/contracts/threadWidget";
import type { McpAppReference } from "@t3tools/shared/mcpApp";
import { part, plural, useGT, useMessages } from "gt-react";
import { PinIcon, PinOffIcon } from "lucide-react";
import type { MouseEvent } from "react";

import { contextMenuSourceOf } from "~/contextMenuSource";
import { getClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { useRightPanelStore } from "~/rightPanelStore";
import { useEnvironmentScope } from "~/state/session";
import { Button } from "../components/ui/button";
import { WidgetIcon, WidgetProgress } from "./WidgetIcon";
import {
  closePeek,
  leavePeek,
  openWidget,
  peekAt,
  runWidgetCommand,
  showWidgetError,
  useWidgetLive,
  useWidgetViewStore,
} from "./widgetLiveStore";
import {
  setWidgetPreference,
  threadWidgets,
  useThreadWidgetPins,
  useWidgetsSupported,
  type WidgetPin,
} from "./widgetPinsStore";

/** The thread's pinned widgets. Pointing at one shows its mini page; a click opens it. */
export function ThreadWidgetBar(props: { readonly threadRef: ScopedThreadRef }) {
  const { threadRef } = props;
  const m = useMessages();
  const pins = useThreadWidgetPins(threadRef);
  const activeWidgetId = useRightPanelStore((state) => {
    const panel = state.byThreadKey[scopedThreadKey(threadRef)];
    return panel?.isOpen && panel.activeSurfaceId?.startsWith("widget:")
      ? panel.activeSurfaceId.slice("widget:".length)
      : null;
  });
  if (pins.length === 0) return null;
  return (
    <div
      role="toolbar"
      aria-label={m(WIDGET_COPY.toolbar)}
      // The padding keeps the badges, which hang over the icons, inside the scrolling area.
      className="-m-2 flex max-w-1/2 max-sm:mr-0 shrink-0 items-center gap-1.5 overflow-x-auto p-2 [-webkit-app-region:no-drag] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {pins.map((pin) => (
        <WidgetButton
          key={pin.id}
          threadRef={threadRef}
          pin={pin}
          active={activeWidgetId === pin.id}
        />
      ))}
    </div>
  );
}

function WidgetButton(props: {
  readonly threadRef: ScopedThreadRef;
  readonly pin: WidgetPin;
  readonly active: boolean;
}) {
  const { threadRef, pin, active } = props;
  const gt = useGT();
  const m = useMessages();
  const key = widgetKey(threadRef, pin.id);
  const { status, commands } = useWidgetLive(key);
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const peeking = useWidgetViewStore((state) => state.peek?.key === key);
  const unread = unreadNotifications(pin);
  const count = unread.length;
  const title = pin.name;
  const newsLabel = gt`${plural(
    { count },
    { one: "1 new notification", other: part`${{ count }} new notifications` },
  )}`;
  const news = count > 0 ? newsLabel : pin.badge;
  // An open mini shows its own news.
  const hasNews = count > 0 && !active;

  const showMenu = async (event: MouseEvent<HTMLElement>) => {
    const icon = event.currentTarget;
    event.preventDefault();
    event.stopPropagation();
    closePeek();
    const { inAppNotificationsEnabled, notificationMode } = getClientSettings();
    const popups = inAppNotificationsEnabled || notificationMode !== "off";
    const clicked = await readLocalApi()?.contextMenu.show(
      [
        // Pointing at the icon shows the mini page only for a mouse.
        ...(hasNews ? [{ id: "news", label: newsLabel }] : []),
        { id: "side", label: gt`Open beside chat`, separatorBefore: hasNews },
        { id: "cover", label: gt`Open over chat` },
        ...(commands ?? []).map((command, index) => ({
          id: `command:${command.id}`,
          label: command.title,
          separatorBefore: index === 0,
        })),
        {
          id: "mute",
          label: gt`Pop-up notifications`,
          checked: popups && pin.muted !== true,
          disabled: !popups,
          separatorBefore: true,
        },
        { id: "sleep", label: m(WIDGET_COPY.background), checked: pin.sleeps !== true },
        ...(canOperate
          ? [{ id: "unpin", label: m(WIDGET_COPY.unpin), separatorBefore: true }]
          : []),
      ],
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
    const command = commands?.find((entry) => `command:${entry.id}` === clicked);
    if (clicked === "side" || clicked === "cover") openWidget(threadRef, pin, clicked);
    else if (clicked === "mute") setWidgetPreference(pin.id, { muted: !pin.muted });
    else if (clicked === "sleep") setWidgetPreference(pin.id, { sleeps: !pin.sleeps });
    else if (clicked === "unpin")
      void threadWidgets
        .edit(threadRef, pin.id, { type: "remove" }, m)
        .catch((error: unknown) => showWidgetError(error, gt`Change not saved`));
    else if (clicked === "news") peekAt(key, icon, true);
    else if (command) runWidgetCommand(threadRef, pin, command);
  };

  return (
    <button
      type="button"
      aria-label={[title, news, status?.text].filter(Boolean).join(", ")}
      aria-pressed={active}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse" && !active) peekAt(key, event.currentTarget);
      }}
      onPointerLeave={leavePeek}
      onContextMenu={(event) => void showMenu(event)}
      onClick={() => {
        if (!active) {
          openWidget(threadRef, pin);
          return;
        }
        const panels = useRightPanelStore.getState();
        // The panel size it is left at is how it opens next time.
        const maximized = panels.byThreadKey[scopedThreadKey(threadRef)]?.maximized;
        setWidgetPreference(pin.id, { layout: maximized ? "cover" : "side" });
        panels.close(threadRef);
      }}
      className={cn(
        "relative flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border outline-none transition-[background-color,border-color,color,scale,opacity] motion-safe:starting:scale-50 motion-safe:starting:opacity-0 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-safe:active:scale-92",
        active
          ? "border-info/50 bg-info/15 text-info-foreground"
          : peeking
            ? "border-border bg-accent text-foreground"
            : "border-border bg-muted/40 text-muted-foreground hover:bg-accent hover:text-foreground",
      )}
    >
      <WidgetIcon pin={pin} />
      <WidgetProgress status={status} />
      <WidgetBadge count={pin.badge} newest={unread[0]?.id} />
    </button>
  );
}

/** The app's own count, in the alert colour while a notification is unread; a dot without a count. */
function WidgetBadge(props: {
  readonly count: number | undefined;
  readonly newest: string | undefined;
}) {
  const { count, newest } = props;
  if (count === undefined && newest === undefined) return null;
  return (
    <span
      // A new notification plays the arrival again.
      key={newest ?? "read"}
      aria-hidden
      className={cn(
        "absolute flex items-center justify-center rounded-full ring-2 ring-background motion-safe:transition-[scale] motion-safe:duration-300 motion-safe:ease-out motion-safe:starting:scale-0",
        count === undefined
          ? "-top-0.5 -right-0.5 size-2"
          : "-top-1.5 -right-1.5 h-3.5 min-w-3.5 px-1 text-3xs font-semibold tabular-nums",
        newest === undefined ? "bg-muted-foreground text-background" : "bg-destructive text-white",
      )}
    >
      {newest === undefined ? null : (
        <span className="absolute inset-0 rounded-full bg-destructive opacity-0 motion-safe:animate-step-ping" />
      )}
      {count === undefined ? null : <span className="relative">{count > 99 ? "99+" : count}</span>}
    </span>
  );
}

/** Pins an app the agent opened to its thread's header, or unpins it. */
export function WidgetPinButton(props: {
  readonly threadRef: ScopedThreadRef;
  readonly sourceThreadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly revision: string;
  readonly app: McpAppReference;
}) {
  const { threadRef, app } = props;
  const gt = useGT();
  const m = useMessages();
  const pinned = useThreadWidgetPins(threadRef).find((pin) => pin.source?.itemId === props.itemId);
  const supported = useWidgetsSupported(threadRef.environmentId);
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  if (!supported || !canOperate) return null;
  return (
    <div className="flex justify-end pt-1">
      <Button
        size="xs"
        variant="ghost-muted"
        onClick={() => {
          const saved = pinned
            ? threadWidgets.edit(threadRef, pinned.id, { type: "remove" }, m)
            : threadWidgets.pinApp(
                {
                  environmentId: threadRef.environmentId,
                  input: {
                    threadId: threadRef.threadId,
                    name: widgetNameForServer(app.server),
                    app: { ...app } as unknown as ThreadWidget["app"],
                    source: {
                      threadId: props.sourceThreadId,
                      itemId: props.itemId,
                      revision: props.revision,
                    },
                  },
                },
                m,
              );
          void saved.catch((error: unknown) => showWidgetError(error, gt`Change not saved`));
        }}
      >
        {pinned ? <PinOffIcon /> : <PinIcon />}
        {m(pinned ? WIDGET_COPY.unpin : WIDGET_COPY.pin)}
      </Button>
    </div>
  );
}
