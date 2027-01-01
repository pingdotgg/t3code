import { useAtomValue } from "@effect/atom-react";
import {
  setWidgetLive as writeWidgetLive,
  type WidgetLive,
  widgetLiveAtom,
} from "@t3tools/client-runtime/thread-widgets/live";
import {
  toWidgetPins,
  type WidgetPhonePreferences,
  type WidgetPin,
} from "@t3tools/client-runtime/thread-widgets/pins";
import { createThreadWidgets } from "@t3tools/client-runtime/thread-widgets/threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMemo } from "react";

import { randomUUID } from "../../platform/native.ts";
import { mcpAppEnvironment } from "../../state/mcpApps.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import { environmentThreadShells, threadEnvironment, threadFamilies } from "../../state/threads.ts";
import { waitForThreadShell } from "../thread/composerLocalCommands.ts";

export const threadWidgets = createThreadWidgets({
  registry: appAtomRegistry,
  mcpApps: mcpAppEnvironment,
  threads: threadEnvironment,
  families: threadFamilies,
  threadShellAtom: environmentThreadShells.threadShellAtom,
  waitForThreadShell,
  canOperate: (environmentId) => readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
  newId: randomUUID,
  creationSource: "mobile",
});

const NO_WIDGETS: ReturnType<typeof threadWidgets.widgetsAtom> = Atom.make(AsyncResult.initial());

/** Undefined until the server's config is here. */
const useServesWidgets = (environmentId: EnvironmentId | null) =>
  useAtomValue(serverEnvironment.configValueAtom(environmentId), (config) =>
    config === null ? undefined : config.environment.capabilities.threadWidgets === true,
  );
export function useCanPinWidgets(environmentId: EnvironmentId): boolean {
  const served = useServesWidgets(environmentId) === true;
  return useEnvironmentScope(environmentId, AuthOrchestrationOperateScope) && served;
}

const NO_PINS: ReadonlyArray<WidgetPin> = [];
function useLoadedPins(ref: ScopedThreadRef | null): ReadonlyArray<WidgetPin> | undefined {
  const served = useServesWidgets(ref?.environmentId ?? null);
  const result = useAtomValue(
    ref === null || served !== true ? NO_WIDGETS : threadWidgets.widgetsAtom(ref),
  );
  return useMemo(() => {
    if (served === false) return NO_PINS;
    const list = AsyncResult.getOrElse(result, () => null);
    return list === null ? undefined : toWidgetPins(list.widgets);
  }, [result, served]);
}
export const useThreadWidgetPins = (ref: ScopedThreadRef | null): ReadonlyArray<WidgetPin> =>
  useLoadedPins(ref) ?? NO_PINS;
/** Undefined while the thread's widgets load, null when this is not one of them. */
export function useThreadWidgetPin(ref: ScopedThreadRef, id: string) {
  const pins = useLoadedPins(ref);
  return pins && (pins.find((pin) => pin.id === id) ?? null);
}

export const useWidgetPreferences = (): WidgetPhonePreferences =>
  useAtomValue(preferencesAtom, (preferences) => preferences.threadWidgets);
export const setWidgetPreference = (id: string, preference: WidgetPhonePreferences[string]) => {
  const all = readPreferences().threadWidgets;
  void savePreferences({ threadWidgets: { ...all, [id]: { ...all[id], ...preference } } });
};

const NOTHING_LIVE: WidgetLive = {};
export const useWidgetLive = (key: string): WidgetLive =>
  useAtomValue(widgetLiveAtom, (all) => all[key] ?? NOTHING_LIVE);
export const setWidgetLive = <Field extends keyof WidgetLive>(
  key: string,
  field: Field,
  value: WidgetLive[Field],
) => writeWidgetLive(appAtomRegistry, key, field, value);
