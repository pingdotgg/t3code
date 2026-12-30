import { useAtomValue } from "@effect/atom-react";
import { canShareWithGuest } from "@t3tools/client-runtime/state/guest-share";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  threadTitleSnoozes,
  threadTitleActions,
  threadTitleDeadline,
} from "@t3tools/client-runtime/state/thread-list";
import { canMarkThreadUnread } from "@t3tools/client-runtime/state/thread-selection";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useNavigation, type StackNavigationProp } from "nitro-ui-navigation";
import { useMessages } from "../../i18n/messages.ts";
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
import type { NavigationFilter } from "../../ui/NavigationBar.tsx";
import { alert, chooseOption, copyText } from "../../ui/uikit.ts";
import * as Actions from "../home/threadListActions.ts";

export function useThreadTitleMenu(
  environmentId: EnvironmentId,
  thread: EnvironmentThreadShell | null,
) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canShare = useAtomValue(serverEnvironment.createGuestShare.permissionAtom(environmentId));
  const environments = useAtomValue(threadListEnvironmentsAtom);
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const listNow = useThreadListNow(thread ? [thread] : []);
  const gateNow = useNowAfter(threadTitleDeadline(thread));
  const now = new Date(Math.max(Date.parse(listNow), gateNow)).toISOString();
  if (!thread || denied || !config) return undefined;
  const menu = threadTitleActions(thread, now);
  if (!menu) return undefined;
  const pin = {
    id: menu.pin,
    title:
      menu.pin === "pinThread"
        ? m(msg({ context: "verb, thread action" })`Pin`)
        : m(msg({ context: "verb, thread action" })`Unpin`),
    systemImage: menu.pin === "pinThread" ? "pin" : "pin.slash",
  };
  const settle = {
    id: "settleThread",
    title: m(msg({ context: "verb, thread action" })`Settle`),
    systemImage: "checkmark",
  };
  const primary = {
    id: menu.primary,
    title:
      menu.primary === "unsnoozeThread"
        ? m(msg("Wake thread"))
        : menu.primary === "unsettleThread"
          ? m(msg({ context: "verb, thread action" })`Un-settle`)
          : settle.title,
    systemImage:
      menu.primary === "unsnoozeThread"
        ? "clock"
        : menu.primary === "unsettleThread"
          ? "arrow.uturn.backward"
          : settle.systemImage,
  };
  const snooze = { id: "snooze", title: m(msg("Snooze until")), systemImage: "clock" };
  const ref = { environmentId, threadId: thread.id };
  const leave = () => {
    if (navigation.isFocused()) navigation.goBack();
  };
  const regenerating = thread.titleRegeneration != null;
  const autoSettle = {
    id: "auto-settle",
    title: m(msg("Auto-settle behavior")),
    systemImage: "timer",
  };
  const items: ReadonlyArray<Omit<NavigationFilter, "group" | "on">> = [
    pin,
    ...(menu.snooze ? [snooze] : []),
    primary,
    ...(menu.settleSnoozed ? [settle] : []),
    ...(canOperate
      ? [
          {
            id: "rename",
            title: m(msg({ context: "verb, thread action" })`Rename`),
            systemImage: "square.and.pencil",
          },
          ...(canMarkThreadUnread(thread)
            ? [{ id: "mark-unread", title: m(msg("Mark unread")), systemImage: "envelope.badge" }]
            : []),
          ...(environments.titleRegenerationEnvironmentIds.has(environmentId)
            ? [
                {
                  id: "regenerate-title",
                  title: regenerating ? m(msg("Regenerating…")) : m(msg("Regenerate title")),
                  systemImage: "arrow.clockwise",
                  disabled: regenerating,
                },
              ]
            : []),
          { id: "copy-thread", title: m(msg("Copy thread")), systemImage: "text.bubble" },
          { id: "copy-thread-id", title: m(msg("Copy thread ID")), systemImage: "doc.on.doc" },
          ...(environments.autoSettleOptOutEnvironmentIds.has(environmentId) ? [autoSettle] : []),
          ...(canShareWithGuest(canShare, config)
            ? [
                {
                  id: "share-guest",
                  title: m(msg("Share with guest")),
                  systemImage: "person.badge.plus",
                },
              ]
            : []),
          {
            id: "archive",
            title: m(msg({ context: "verb, thread action" })`Archive`),
            systemImage: "archivebox",
          },
          {
            id: "delete",
            title: m(msg({ context: "verb, thread action" })`Delete`),
            systemImage: "trash",
            destructive: true,
          },
        ]
      : []),
  ];
  return {
    items: items.map((item) => ({ ...item, group: "thread", on: false })),
    onSelect: async (id: string) => {
      if (id === pin.id) return void Actions[pin.id](thread);
      if (id === primary.id) return void Actions[primary.id](thread);
      if (id === settle.id) return void Actions.settleThread(thread);
      switch (id) {
        case "rename":
          return Actions.renameThread(thread);
        case "mark-unread":
          return Actions.markThreadUnread(thread);
        case "regenerate-title":
          return void Actions.regenerateThreadTitle(thread);
        case "copy-thread":
          return copyText(threadChipCopyTarget(ref, thread.title, undefined, m).value);
        case "copy-thread-id":
          return copyText(thread.id);
        case "share-guest":
          return navigation.push("ThreadGuestShare", ref);
        case "auto-settle": {
          const never = thread.autoSettleDisabledAt != null;
          const choice = await chooseOption(autoSettle.title, [
            { title: m(msg("Follow settings")), selected: !never },
            {
              title: m(msg({ context: "never auto-settle this thread" })`Never`),
              selected: never,
            },
          ]);
          if (choice === 0 || choice === 1) void Actions.setThreadAutoSettle(thread, choice === 0);
          return;
        }
        case "archive":
          return void Actions.archiveThread(thread, leave);
        case "delete":
          return void Actions.confirmDeleteThread(thread, leave);
      }
      if (id !== snooze.id || !menu.snooze) return;
      const choices = threadTitleSnoozes(new Date(), config.settings.snoozePresets, m);
      const index = await chooseOption(snooze.title, [
        ...choices.map(({ title, subtitle }) => ({
          title: [title, subtitle].filter(Boolean).join(" · "),
          selected: false,
        })),
        { title: m(msg({ context: "custom snooze time" })`Custom…`), selected: false },
      ]);
      const preset = choices[index];
      const until = index === choices.length ? await Actions.chooseCustomSnooze() : preset?.pick();
      if (!until) {
        if (preset)
          alert(
            m(msg("Could not snooze thread")),
            m(msg("That snooze time has passed. Choose another time.")),
          );
        return;
      }
      // Another client can schedule recovery while the picker is open.
      const current = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
      const live = current && threadTitleActions(current, new Date().toISOString());
      if (!current || !live || live.primary === "unsnoozeThread") {
        alert(m(msg("Could not snooze thread")), m(msg("This action is unavailable.")));
        return;
      }
      await Actions.snoozeThread(current, until);
    },
  };
}
