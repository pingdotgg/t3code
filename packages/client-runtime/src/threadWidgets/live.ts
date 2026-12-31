import type { T3Command, T3Context, T3Status } from "@t3tools/shared/mcpAppHostApi";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { WidgetEmit, WidgetWireEvents } from "./features.ts";

/** What a widget is doing right now; its `WidgetPin` is what is kept. */
export interface WidgetLive {
  readonly status?: T3Status | undefined;
  readonly commands?: ReadonlyArray<T3Command> | undefined;
  /** What the user has selected in the app, for the message box. */
  readonly context?: T3Context | undefined;
  /** A phone shows it on its own screen, where its app runs instead of in the background. */
  readonly open?: true | undefined;
  /** An unsent message. */
  readonly draft?: string | undefined;
}

/** By `widgetKey`. */
export const widgetLiveAtom = Atom.make<Readonly<Record<string, WidgetLive | undefined>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("thread-widgets:live"),
);

export const setWidgetLive = <Field extends keyof WidgetLive>(
  registry: AtomRegistry.AtomRegistry,
  key: string,
  field: Field,
  value: WidgetLive[Field],
) =>
  registry.update(widgetLiveAtom, (all) => {
    const { [field]: _previous, ...rest } = all[key] ?? {};
    return { ...all, [key]: value === undefined ? rest : { ...rest, [field]: value } };
  });

const running = new Map<string, { readonly emit: WidgetEmit; readonly onScreen: boolean }>();
const waiting = new Map<
  string,
  ReadonlyArray<{ readonly onScreenOnly: boolean; readonly deliver: (emit: WidgetEmit) => void }>
>();

/**
 * Called once the app's page answers; it then gets what was meant for it while it loaded. A phone
 * calls it again as the app's own screen comes to the front (`onScreen`) or is covered.
 */
export function attachWidgetApp(key: string, emit: WidgetEmit, onScreen = false) {
  const app = { emit, onScreen };
  running.set(key, app);
  const queued = waiting.get(key) ?? [];
  waiting.delete(key);
  // A page behind the thread leaves what the user opened the app for to the one on screen.
  const kept = onScreen ? [] : queued.filter(({ onScreenOnly }) => onScreenOnly);
  if (kept.length > 0) waiting.set(key, kept);
  for (const entry of queued) if (!kept.includes(entry)) entry.deliver(emit);
  return () => {
    if (running.get(key) === app) running.delete(key);
  };
}

/** The user left the app's own screen, so what they opened it for must not run on a later visit. */
export function dropOnScreenEvents(key: string) {
  const kept = (waiting.get(key) ?? []).filter(({ onScreenOnly }) => !onScreenOnly);
  if (kept.length > 0) waiting.set(key, kept);
  else waiting.delete(key);
}

/** Whether the app got it right away. Otherwise it waits for the next page that loads. */
export function emitToWidget<Name extends keyof WidgetWireEvents>(
  key: string,
  name: Name,
  value: WidgetWireEvents[Name],
  /** For what a phone also opens the app for: only the app on screen now will still be running. */
  onScreenOnly = false,
) {
  const app = running.get(key);
  if (app && (app.onScreen || !onScreenOnly)) {
    app.emit(name, value);
    return true;
  }
  waiting.set(key, [
    ...(waiting.get(key) ?? []),
    { onScreenOnly, deliver: (later) => later(name, value) },
  ]);
  return false;
}
