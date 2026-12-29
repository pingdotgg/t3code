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

const running = new Map<string, WidgetEmit>();
const waiting = new Map<string, Array<(emit: WidgetEmit) => void>>();

/** Called once the app's page answers; it then gets what was meant for it while it loaded. */
export function attachWidgetApp(key: string, emit: WidgetEmit) {
  running.set(key, emit);
  for (const deliver of waiting.get(key) ?? []) deliver(emit);
  waiting.delete(key);
  return () => {
    if (running.get(key) === emit) running.delete(key);
  };
}

export function emitToWidget<Name extends keyof WidgetWireEvents>(
  key: string,
  name: Name,
  value: WidgetWireEvents[Name],
  /** The app is about to load again, as it does when a phone opens it on its own screen. */
  reloading = false,
) {
  const emit = reloading ? undefined : running.get(key);
  if (emit) emit(name, value);
  else waiting.set(key, [...(waiting.get(key) ?? []), (later) => later(name, value)]);
}
