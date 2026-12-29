import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadWidget, ThreadWidgetChange } from "@t3tools/contracts/threadWidget";
import { type AtomCommandResult, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { type McpAppReference, readMcpAppReference } from "@t3tools/shared/mcpApp";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../lib/storage";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { mcpAppEnvironment } from "../state/mcpApps";
import { useEnvironmentQueryData } from "../state/query";

/** How this person likes a widget on this device. Everything else about it is on the server. */
interface WidgetPreference {
  readonly muted?: boolean;
  /** Runs only while it is on screen. */
  readonly sleeps?: boolean;
  /** Whether it opens beside the chat or covering it. */
  readonly layout?: "side" | "cover";
}

export interface WidgetPin extends Omit<ThreadWidget, "app">, WidgetPreference {
  readonly app: McpAppReference;
}

const usePreferences = create<{ readonly byId: Readonly<Record<string, WidgetPreference>> }>()(
  persist(() => ({ byId: {} }), {
    name: "t3code:widget-preferences:v1",
    storage: createJSONStorage(() =>
      resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
    ),
  }),
);

export const setWidgetPreference = (id: string, preference: WidgetPreference) =>
  usePreferences.setState(({ byId }) => ({
    byId: { ...byId, [id]: { ...byId[id], ...preference } },
  }));

const widgetsAtom = (ref: ScopedThreadRef) =>
  mcpAppEnvironment.threadWidgets({
    environmentId: ref.environmentId,
    input: { threadId: ref.threadId },
  });

const toPins = (
  widgets: ReadonlyArray<ThreadWidget>,
  byId: Readonly<Record<string, WidgetPreference>>,
): ReadonlyArray<WidgetPin> =>
  widgets.flatMap((widget) => {
    const app = readMcpAppReference(widget.app);
    return app === undefined ? [] : [{ ...widget, ...byId[widget.id], app }];
  });

export function useThreadWidgetPins(ref: ScopedThreadRef | null): ReadonlyArray<WidgetPin> {
  const data = useEnvironmentQueryData(ref === null ? null : widgetsAtom(ref));
  const byId = usePreferences((state) => state.byId);
  return toPins(data?.widgets ?? [], byId);
}

export function readWidgetPins(ref: ScopedThreadRef): ReadonlyArray<WidgetPin> {
  const { widgets } = AsyncResult.getOrElse(appAtomRegistry.get(widgetsAtom(ref)), () => ({
    widgets: [],
  }));
  return toPins(widgets, usePreferences.getState().byId);
}

export const readWidgetPin = (ref: ScopedThreadRef, id: string) =>
  readWidgetPins(ref).find((pin) => pin.id === id);

/** False also while the thread's widgets are not loaded, when nobody can tell. */
export const isWidgetUnpinned = (ref: ScopedThreadRef, id: string) =>
  AsyncResult.isSuccess(appAtomRegistry.get(widgetsAtom(ref))) &&
  readWidgetPin(ref, id) === undefined;

export const changeWidget = (
  ref: ScopedThreadRef,
  id: ThreadWidget["id"],
  change: ThreadWidgetChange,
): Promise<AtomCommandResult<{ readonly version: number }, unknown>> =>
  runAtomCommand(appAtomRegistry, mcpAppEnvironment.changeWidget, {
    environmentId: ref.environmentId,
    input: { id, change },
  });

export const unreadNotifications = (pin: WidgetPin) =>
  pin.notifications.filter((entry) => !entry.read);
