import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadWidgetNotification } from "@t3tools/contracts/threadWidget";
import type { T3Command, T3Context, T3Status } from "@t3tools/shared/mcpAppHostApi";
import { create } from "zustand";

import { toastManager } from "../components/ui/toast";
import { isConfirmDialogActive } from "../confirmDialog";
import { useRightPanelStore } from "../rightPanelStore";
import type { WidgetWireEvents } from "./widgetFeatures";
import {
  changeWidget,
  isWidgetUnpinned,
  readWidgetPin,
  setWidgetPreference,
  unreadNotifications,
  type WidgetPin,
} from "./widgetPinsStore";

export const widgetKey = (ref: ScopedThreadRef, pinId: string) =>
  `${scopedThreadKey(ref)}|${pinId}`;

interface WidgetLiveState {
  /** The widget whose mini page is showing, and the icon it hangs from. */
  readonly peek: { readonly key: string; readonly anchor: HTMLElement } | null;
  /** Where the right panel wants each open widget drawn. */
  readonly slots: Readonly<Record<string, HTMLElement>>;
  readonly status: Readonly<Record<string, T3Status>>;
  readonly commands: Readonly<Record<string, ReadonlyArray<T3Command>>>;
  /** What the user has selected in the app, for the message box. */
  readonly context: Readonly<Record<string, T3Context>>;
  /** An unsent message. */
  readonly draft: Readonly<Record<string, string>>;
}

/** What a widget is doing right now; `widgetPinsStore` holds what is kept. */
export const useWidgetLiveStore = create<WidgetLiveState>()(() => ({
  peek: null,
  slots: {},
  status: {},
  commands: {},
  context: {},
  draft: {},
}));

export const setWidgetLive = <Field extends Exclude<keyof WidgetLiveState, "peek">>(
  field: Field,
  key: string,
  value: WidgetLiveState[Field][string] | undefined,
) =>
  useWidgetLiveStore.setState((state) => {
    const { [key]: _previous, ...rest } = state[field] as Record<string, unknown>;
    return { [field]: value === undefined ? rest : { ...rest, [key]: value } };
  });

type Emit = <Name extends keyof WidgetWireEvents>(
  name: Name,
  value: WidgetWireEvents[Name],
) => void;
const running = new Map<string, Emit>();
const waiting = new Map<string, Array<(emit: Emit) => void>>();

/** Called once the app's page answers; it then gets what was meant for it while it loaded. */
export function attachWidgetApp(key: string, emit: Emit) {
  running.set(key, emit);
  for (const deliver of waiting.get(key) ?? []) deliver(emit);
  waiting.delete(key);
  return () => {
    if (running.get(key) === emit) running.delete(key);
  };
}

function emitToWidget<Name extends keyof WidgetWireEvents>(
  key: string,
  name: Name,
  value: WidgetWireEvents[Name],
) {
  const emit = running.get(key);
  if (emit) emit(name, value);
  else waiting.set(key, [...(waiting.get(key) ?? []), (later) => later(name, value)]);
}

const popups: string[] = [];
export const trackWidgetPopup = (toastId: string) => popups.push(toastId);
/** A pop-up sits over the mini page and the panel, which show the same news. */
function dismissPopups() {
  for (const toastId of popups.splice(0)) toastManager.close(toastId);
}

const PEEK_OPEN_MS = 180;
const PEEK_CLOSE_MS = 180;
let peekTimer: ReturnType<typeof setTimeout> | undefined;

export function peekAt(key: string, anchor: HTMLElement) {
  clearTimeout(peekTimer);
  const { peek } = useWidgetLiveStore.getState();
  const show = () => {
    dismissPopups();
    useWidgetLiveStore.setState({ peek: { key, anchor } });
  };
  if (peek !== null) show();
  else peekTimer = setTimeout(show, PEEK_OPEN_MS);
}
export const keepPeek = () => clearTimeout(peekTimer);
export function closePeek() {
  clearTimeout(peekTimer);
  if (useWidgetLiveStore.getState().peek !== null) useWidgetLiveStore.setState({ peek: null });
}
export function leavePeek() {
  clearTimeout(peekTimer);
  peekTimer = setTimeout(() => {
    const view = useWidgetLiveStore.getState().peek?.anchor.ownerDocument.defaultView;
    // Going to answer a question the app asked is not leaving it.
    if (!isConfirmDialogActive(view ?? undefined)) closePeek();
  }, PEEK_CLOSE_MS);
}

export function markWidgetRead(ref: ScopedThreadRef, pinId: string) {
  const pin = readWidgetPin(ref, pinId);
  if (pin && unreadNotifications(pin).length > 0) void changeWidget(ref, pin.id, { type: "read" });
}

export function openWidget(ref: ScopedThreadRef, pin: WidgetPin, layout = pin.layout ?? "side") {
  closePeek();
  dismissPopups();
  markWidgetRead(ref, pin.id);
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
  if (isWidgetUnpinned(ref, pin.id)) return;
  openWidget(ref, pin);
  emitToWidget(widgetKey(ref, pin.id), "notification", {
    id,
    ...(data === undefined ? {} : { data }),
  });
}
