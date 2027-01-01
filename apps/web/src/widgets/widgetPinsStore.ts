import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  toWidgetPins,
  type WidgetPin as KeptWidgetPin,
} from "@t3tools/client-runtime/thread-widgets/pins";
import { createThreadWidgets } from "@t3tools/client-runtime/thread-widgets/threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../lib/storage";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { waitForThreadShell } from "../state/entities";
import { mcpAppEnvironment } from "../state/mcpApps";
import { useEnvironmentQueryData } from "../state/query";
import { serverEnvironment } from "../state/server";
import { readEnvironmentScope } from "../state/session";
import { environmentThreadShells, threadEnvironment, threadFamilies } from "../state/threads";

/** How this person likes a widget on this device. Everything else about it is on the server. */
interface WidgetPreference {
  readonly muted?: boolean;
  /** Runs only while it is on screen. */
  readonly sleeps?: boolean;
  /** Whether it opens beside the chat or covering it. */
  readonly layout?: "side" | "cover";
}

export type WidgetPin = KeptWidgetPin & WidgetPreference;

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

export const threadWidgets = createThreadWidgets({
  registry: appAtomRegistry,
  mcpApps: mcpAppEnvironment,
  threads: threadEnvironment,
  families: threadFamilies,
  threadShellAtom: environmentThreadShells.threadShellAtom,
  waitForThreadShell,
  canOperate: (environmentId) => readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
  newId: randomUUID,
});

/** An older server has no widgets, nor the request that lists them. */
export const useWidgetsSupported = (environmentId: EnvironmentId | null) =>
  useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.threadWidgets === true,
  );

function useThreadWidgets(ref: ScopedThreadRef | null) {
  const supported = useWidgetsSupported(ref?.environmentId ?? null);
  return useEnvironmentQueryData(
    ref === null || !supported ? null : threadWidgets.widgetsAtom(ref),
  );
}

/** An older server never lists any, so there is nothing to wait for. */
export function useThreadWidgetsLoaded(ref: ScopedThreadRef): boolean {
  const unsupported = useAtomValue(
    serverEnvironment.configValueAtom(ref.environmentId),
    (config) => config !== null && config.environment.capabilities.threadWidgets !== true,
  );
  return useThreadWidgets(ref) !== null || unsupported;
}

export function useThreadWidgetPins(ref: ScopedThreadRef | null): ReadonlyArray<WidgetPin> {
  const data = useThreadWidgets(ref);
  const byId = usePreferences((state) => state.byId);
  return toWidgetPins(data?.widgets ?? []).map((pin) => ({ ...pin, ...byId[pin.id] }));
}

export function readWidgetPin(ref: ScopedThreadRef, id: string): WidgetPin | undefined {
  const pin = threadWidgets.readPin(ref, id);
  return pin && { ...pin, ...usePreferences.getState().byId[id] };
}

export const readWidgetLayout = (id: string) => usePreferences.getState().byId[id]?.layout;

export const isWidgetMuted = (id: string) => usePreferences.getState().byId[id]?.muted === true;
