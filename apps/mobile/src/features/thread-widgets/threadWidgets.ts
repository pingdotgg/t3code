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
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useNavigation } from "@react-navigation/native";

import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { mcpAppEnvironment } from "../../state/mcpApps";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useEnvironmentQuery } from "../../state/query";
import { readEnvironmentScope } from "../../state/session";
import { environmentThreadShells, threadEnvironment, threadFamilies } from "../../state/threads";
import { waitForThreadShell } from "../threads/threadForkNavigation";

export const threadWidgets = createThreadWidgets({
  registry: appAtomRegistry,
  mcpApps: mcpAppEnvironment,
  threads: threadEnvironment,
  families: threadFamilies,
  threadShellAtom: environmentThreadShells.threadShellAtom,
  waitForThreadShell,
  canOperate: (environmentId) => readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
  newId: uuidv4,
});

export function useThreadWidgetPins(ref: ScopedThreadRef | null): ReadonlyArray<WidgetPin> {
  const { data } = useEnvironmentQuery(ref === null ? null : threadWidgets.widgetsAtom(ref));
  return toWidgetPins(data?.widgets ?? []);
}

const NO_PREFERENCES: WidgetPhonePreferences = {};
export const useWidgetPreferences = (): WidgetPhonePreferences =>
  useAtomValue(mobilePreferencesAtom, (preferences) =>
    AsyncResult.isSuccess(preferences)
      ? (preferences.value.threadWidgets ?? NO_PREFERENCES)
      : NO_PREFERENCES,
  );
export const setWidgetPreference = (id: string, preference: WidgetPhonePreferences[string]) =>
  void runAtomCommand(appAtomRegistry, saveMobilePreferences, {
    transform: ({ threadWidgets: all = NO_PREFERENCES }) => ({
      threadWidgets: { ...all, [id]: { ...all[id], ...preference } },
    }),
  });

const NOTHING_LIVE: WidgetLive = {};
export const useWidgetLive = (key: string): WidgetLive =>
  useAtomValue(widgetLiveAtom, (all) => all[key] ?? NOTHING_LIVE);
export const setWidgetLive = <Field extends keyof WidgetLive>(
  key: string,
  field: Field,
  value: WidgetLive[Field],
) => writeWidgetLive(appAtomRegistry, key, field, value);

export function useOpenWidget() {
  const navigation = useNavigation();
  return threadWidgets.screenOpener((params) => navigation.navigate("ThreadWidget", params));
}
