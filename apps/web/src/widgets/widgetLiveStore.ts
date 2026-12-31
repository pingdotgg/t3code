import { useAtomValue } from "@effect/atom-react";
import {
  emitToWidget,
  setWidgetLive as writeWidgetLive,
  type WidgetLive,
  widgetLiveAtom,
} from "@t3tools/client-runtime/thread-widgets/live";
import { widgetKey } from "@t3tools/client-runtime/thread-widgets/pins";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadWidgetNotification } from "@t3tools/contracts/threadWidget";
import type { T3Command } from "@t3tools/shared/mcpAppHostApi";
import { create } from "zustand";

import { toastManager } from "../components/ui/toast";
import { isConfirmDialogActive } from "../confirmDialog";
import { useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  readWidgetLayout,
  setWidgetPreference,
  threadWidgets,
  type WidgetPin,
} from "./widgetPinsStore";

interface WidgetViewState {
  /** The widget whose mini page is showing, and the icon it hangs from. */
  readonly peek: {
    readonly key: string;
    readonly anchor: HTMLElement;
    /** Opened from the keyboard, so it takes the focus. */
    readonly focus: boolean;
  } | null;
  /** Where the right panel wants each open widget drawn. */
  readonly slots: Readonly<Record<string, HTMLElement>>;
}

/** Where each widget is on screen; `widgetLiveAtom` holds what its app is doing. */
export const useWidgetViewStore = create<WidgetViewState>()(() => ({ peek: null, slots: {} }));

export const setWidgetSlot = (key: string, element: HTMLElement | undefined) =>
  useWidgetViewStore.setState(({ slots: { [key]: _previous, ...slots } }) => ({
    slots: element === undefined ? slots : { ...slots, [key]: element },
  }));

export const showWidgetError = (error: unknown, title: string) =>
  toastManager.add({
    type: "error",
    title,
    description: error instanceof Error ? error.message : undefined,
  });

const NOTHING_LIVE: WidgetLive = {};
export const useWidgetLive = (key: string): WidgetLive =>
  useAtomValue(widgetLiveAtom, (all) => all[key] ?? NOTHING_LIVE);
export const setWidgetLive = <Field extends keyof WidgetLive>(
  key: string,
  field: Field,
  value: WidgetLive[Field],
) => writeWidgetLive(appAtomRegistry, key, field, value);

const popups: string[] = [];
export const trackWidgetPopup = (toastId: string) => popups.push(toastId);
/** A pop-up sits over the mini page and the panel, which show the same news. */
function dismissPopups() {
  for (const toastId of popups.splice(0)) toastManager.close(toastId);
}

const PEEK_OPEN_MS = 180;
const PEEK_CLOSE_MS = 180;
let peekTimer: ReturnType<typeof setTimeout> | undefined;

export function peekAt(key: string, anchor: HTMLElement, focus = false) {
  clearTimeout(peekTimer);
  const { peek } = useWidgetViewStore.getState();
  const show = () => {
    dismissPopups();
    useWidgetViewStore.setState({ peek: { key, anchor, focus } });
  };
  if (peek !== null || focus) show();
  else peekTimer = setTimeout(show, PEEK_OPEN_MS);
}
export const keepPeek = () => clearTimeout(peekTimer);
export function closePeek() {
  clearTimeout(peekTimer);
  if (useWidgetViewStore.getState().peek !== null) useWidgetViewStore.setState({ peek: null });
}
export function closePeekOnEscape() {
  const { peek } = useWidgetViewStore.getState();
  if (peek === null) return;
  const { activeElement, defaultView } = peek.anchor.ownerDocument;
  // A question the app asked takes the key.
  if (isConfirmDialogActive(defaultView ?? undefined)) return;
  if (activeElement?.closest('[data-widget-view="peek"]')) peek.anchor.focus();
  closePeek();
}
export function leavePeek() {
  clearTimeout(peekTimer);
  peekTimer = setTimeout(() => {
    const view = useWidgetViewStore.getState().peek?.anchor.ownerDocument.defaultView;
    // Going to answer a question the app asked is not leaving it.
    if (!isConfirmDialogActive(view ?? undefined)) closePeek();
  }, PEEK_CLOSE_MS);
}

export function openWidget(
  ref: ScopedThreadRef,
  pin: WidgetPin,
  // A notification may hold a pin from before the user last chose one.
  layout = readWidgetLayout(pin.id) ?? "side",
) {
  closePeek();
  dismissPopups();
  threadWidgets.markRead(ref, pin.id);
  setWidgetPreference(pin.id, { layout });
  useRightPanelStore.getState().openWidget(ref, {
    pinId: pin.id,
    title: pin.name,
    cover: layout === "cover",
  });
}

export function runWidgetCommand(ref: ScopedThreadRef, pin: WidgetPin, command: T3Command) {
  if (command.open !== false) openWidget(ref, pin);
  emitToWidget(widgetKey(ref, pin.id), "command", { id: command.id });
}

export function openWidgetNotification(
  ref: ScopedThreadRef,
  pin: WidgetPin,
  { id, data }: ThreadWidgetNotification,
) {
  // The widget may be gone by the time the user opens its news.
  if (threadWidgets.isUnpinned(ref, pin.id)) return;
  openWidget(ref, pin);
  emitToWidget(widgetKey(ref, pin.id), "notification", {
    id,
    ...(data === undefined ? {} : { data }),
  });
}
