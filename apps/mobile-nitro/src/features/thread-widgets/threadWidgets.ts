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
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMemo } from "react";

import { randomUUID } from "../../platform/native.ts";
import { mcpAppEnvironment } from "../../state/mcpApps.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope } from "../../state/server.ts";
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
});

const NO_WIDGETS: ReturnType<typeof threadWidgets.widgetsAtom> = Atom.make(AsyncResult.initial());

export function useThreadWidgetPins(ref: ScopedThreadRef | null): ReadonlyArray<WidgetPin> {
  const result = useAtomValue(ref === null ? NO_WIDGETS : threadWidgets.widgetsAtom(ref));
  return useMemo(
    () => toWidgetPins(AsyncResult.getOrElse(result, () => null)?.widgets ?? []),
    [result],
  );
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
