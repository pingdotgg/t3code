import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  threadListMinute,
  threadTitleDeadline,
  threadTitleMenuState,
} from "@t3tools/client-runtime/state/thread-list";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useNavigation, type StackNavigationProp } from "nitro-ui-navigation";
import { useMessages } from "../../i18n/messages.ts";
import { useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  serverEnvironment,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/server.ts";
import {
  threadListEnvironmentsAtom,
  useNowAfter,
  useThreadListNow,
} from "../../state/threadList.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import type { MenuEntry } from "../../ui/ContextMenu.tsx";
import { alert, chooseOption } from "../../ui/uikit.ts";
import * as Actions from "../home/threadListActions.ts";
import {
  rowSnoozeMenu,
  runThreadMenuAction,
  threadMenu,
  triageMenu,
} from "../home/ThreadListRow.tsx";
import { threadScreensOnTop } from "./messageLinks.ts";

/** The sheet can't show a choice as disabled, so it leaves out those and submenus with nothing else. */
function canChoose(entry: MenuEntry): boolean {
  return entry.children ? entry.children.some(canChoose) : entry.disabled !== true;
}

/** Actions that don't need permission to operate; the menu lists sharing only where it is allowed. */
const READ_ONLY_ACTION_IDS = new Set(["share-guest", "copy-thread", "copy-thread-id"]);

function readOnlyMenu(entries: ReadonlyArray<MenuEntry>): ReadonlyArray<MenuEntry> {
  return entries.flatMap((entry) =>
    entry.children ? readOnlyMenu(entry.children) : READ_ONLY_ACTION_IDS.has(entry.id) ? entry : [],
  );
}

/** The thread's row menu under its title. The native title menu is flat, so submenus open as sheets. */
export function useThreadTitleMenu(
  environmentId: EnvironmentId,
  thread: EnvironmentThreadShell | null,
) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const environments = useAtomValue(threadListEnvironmentsAtom);
  const listNow = useThreadListNow(thread ? [thread] : []);
  const gateNow = useNowAfter(threadTitleDeadline(thread));
  const now = new Date(Math.max(Date.parse(listNow), gateNow)).toISOString();
  if (!thread || !config) return undefined;
  const state = threadTitleMenuState(thread, now);
  if (!state) return undefined;
  const ref = { environmentId, threadId: thread.id };
  const presetSettings = environments.snoozePresetsByEnvironmentId.get(environmentId);
  const readMenu = (minute: string) => {
    const snooze =
      state.snoozable && environments.snoozeEnvironmentIds.has(environmentId)
        ? rowSnoozeMenu(minute, presetSettings, m)
        : null;
    const entries = threadMenu({
      thread,
      variant: state.variant,
      snoozed: state.snoozed,
      context: {
        settlementSupported: environments.settlementEnvironmentIds.has(environmentId),
        pinningSupported: environments.pinningEnvironmentIds.has(environmentId),
        autoSettleOptOutSupported: environments.autoSettleOptOutEnvironmentIds.has(environmentId),
        titleRegenerationSupported: environments.titleRegenerationEnvironmentIds.has(environmentId),
      },
      canOperate,
      snoozeEntries: snooze && snooze.entries,
      resolve: m,
    }).filter(({ id }) => id !== "unsnooze" || !state.wakesFromCard);
    return {
      entries: denied ? readOnlyMenu(entries) : canOperate ? entries : triageMenu(entries),
      shownPresets: snooze?.presets ?? [],
    };
  };
  const snooze = async (snoozedUntil: string) => {
    // Another client can schedule recovery while the picker is open.
    const current = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
    const live = current && threadTitleMenuState(current, new Date().toISOString());
    if (!current || !live || live.snoozed) {
      alert(m(msg("Could not snooze thread")), m(msg("This action is unavailable.")));
      return false;
    }
    return Actions.snoozeThread(current, snoozedUntil);
  };
  return {
    items: readMenu(threadListMinute(now)).entries.map((entry) => ({
      id: entry.id,
      title: entry.title,
      group: "thread",
      on: false,
      ...(entry.systemImage === undefined ? {} : { systemImage: entry.systemImage }),
      ...(entry.destructive === true ? { destructive: true } : {}),
    })),
    onSelect: async (id: string) => {
      const { entries, shownPresets } = readMenu(threadListMinute(new Date().toISOString()));
      let entry: MenuEntry | undefined = entries.find((candidate) => candidate.id === id);
      while (entry?.children) {
        const choices: ReadonlyArray<MenuEntry> = entry.children.filter(canChoose);
        const index = await chooseOption(
          entry.title,
          choices.map((choice) => ({
            title: [choice.title, choice.subtitle].filter(Boolean).join(" · "),
            selected: choice.on === true,
          })),
        );
        entry = choices[index];
      }
      if (!entry) return;
      const done = await runThreadMenuAction(entry.id, {
        thread,
        navigation,
        splitRole,
        shownPresets,
        presetSettings,
        snooze,
        resolve: m,
      });
      if (!done || (entry.id !== "archive" && entry.id !== "delete")) return;
      const { routes, index } = navigation.getState();
      const screens = threadScreensOnTop(routes, index, ref);
      if (screens > 0) navigation.pop(screens);
    },
  };
}
