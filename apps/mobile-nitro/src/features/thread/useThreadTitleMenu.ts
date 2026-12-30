import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  threadTitleSnoozes,
  threadTitleActions,
  threadTitleDeadline,
  threadTitleRowActions,
  routesAfterThreadRemoval,
  type ThreadTitleRowAction,
} from "@t3tools/client-runtime/state/thread-list";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useNavigation, type StackNavigationProp } from "nitro-ui-navigation";
import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScopeDenied } from "../../state/server.ts";
import { useNowAfter, useThreadListNow } from "../../state/threadList.ts";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads.ts";
import type { NavigationFilter } from "../../ui/NavigationBar.tsx";
import { alert, chooseOption, copyText } from "../../ui/uikit.ts";
import * as Actions from "../home/threadListActions.ts";

export function useThreadTitleMenu(
  environmentId: EnvironmentId,
  thread: EnvironmentThreadShell | null,
  permitted: { readonly operate: boolean; readonly share: boolean },
) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const listNow = useThreadListNow(thread ? [thread] : []);
  const gateNow = useNowAfter(threadTitleDeadline(thread));
  const now = new Date(Math.max(Date.parse(listNow), gateNow)).toISOString();
  if (!thread || denied || !config) return undefined;
  const menu = threadTitleActions(thread, now);
  if (!menu) return undefined;
  const pin = menu.pin && {
    id: menu.pin,
    title:
      menu.pin === "pinThread"
        ? m(msg({ context: "verb, thread action" })`Pin`)
        : m(msg({ context: "verb, thread action" })`Unpin`),
    systemImage: menu.pin === "pinThread" ? "pin" : "pin.slash",
  };
  const settle = {
    id: "settleThread" as const,
    title: m(msg({ context: "verb, thread action" })`Settle`),
    systemImage: "checkmark",
  };
  const primary =
    menu.primary === "unsnoozeThread"
      ? { id: menu.primary, title: m(msg("Wake thread")), systemImage: "clock" }
      : menu.primary === "unsettleThread"
        ? {
            id: menu.primary,
            title: m(msg({ context: "verb, thread action" })`Un-settle`),
            systemImage: "arrow.uturn.backward",
          }
        : menu.primary && settle;
  const snooze = { id: "snooze", title: m(msg("Snooze until")), systemImage: "clock" };
  const ref = { environmentId, threadId: thread.id };
  const regenerating = thread.titleRegeneration != null;
  const entries: Record<ThreadTitleRowAction, Omit<NavigationFilter, "id" | "group" | "on">> = {
    rename: {
      title: m(msg({ context: "verb, thread action" })`Rename`),
      systemImage: "square.and.pencil",
    },
    "mark-unread": { title: m(msg("Mark unread")), systemImage: "envelope.badge" },
    "regenerate-title": {
      title: regenerating ? m(msg("Regenerating…")) : m(msg("Regenerate title")),
      systemImage: "arrow.clockwise",
      disabled: regenerating,
    },
    "copy-thread": { title: m(msg("Copy thread")), systemImage: "text.bubble" },
    "copy-thread-id": { title: m(msg("Copy thread ID")), systemImage: "doc.on.doc" },
    "auto-settle": { title: m(msg("Auto-settle behavior")), systemImage: "timer" },
    "share-guest": { title: m(msg("Share with guest")), systemImage: "person.badge.plus" },
    archive: {
      title: m(msg({ context: "verb, thread action" })`Archive`),
      systemImage: "archivebox",
    },
    delete: {
      title: m(msg({ context: "verb, thread action" })`Delete`),
      systemImage: "trash",
      destructive: true,
    },
  };
  const leave = (action: "archive" | "delete") => {
    const state = navigation.getState();
    const routes = routesAfterThreadRemoval(state.routes, ref, action, (threadId) => {
      const target = { environmentId, threadId };
      const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(target));
      if (shell || action !== "delete") return shell;
      const detail = environmentThreadDetails.threadAtom(target);
      if (!appAtomRegistry.getNodes().has(detail)) return null;
      return appAtomRegistry.get(detail)?.projection.thread ?? null;
    });
    if (routes?.length) navigation.reset({ ...state, index: routes.length - 1, routes });
  };
  const run: Record<ThreadTitleRowAction, () => unknown> = {
    rename: () => Actions.renameThread(thread),
    "mark-unread": () => Actions.markThreadUnread(thread),
    "regenerate-title": () => Actions.regenerateThreadTitle(thread),
    "copy-thread": () => copyText(threadChipCopyTarget(ref, thread.title, undefined, m).value),
    "copy-thread-id": () => copyText(thread.id),
    "auto-settle": async () => {
      const never = thread.autoSettleDisabledAt != null;
      const choice = await chooseOption(entries["auto-settle"].title, [
        { title: m(msg("Follow settings")), selected: !never },
        { title: m(msg({ context: "never auto-settle this thread" })`Never`), selected: never },
      ]);
      if (choice === 0 || choice === 1) await Actions.setThreadAutoSettle(thread, choice === 0);
    },
    "share-guest": () => navigation.push("ThreadGuestShare", ref),
    archive: () => Actions.archiveThread(thread, () => leave("archive")),
    delete: () => Actions.confirmDeleteThread(thread, () => leave("delete")),
  };
  const rowActions = threadTitleRowActions(thread, config.environment.capabilities, permitted);
  const items = [
    ...(pin ? [pin] : []),
    ...(menu.snooze ? [snooze] : []),
    ...(primary ? [primary] : []),
    ...(menu.settleSnoozed ? [settle] : []),
    ...rowActions.map((id) => ({ id, ...entries[id] })),
  ];
  if (!items.length) return undefined;
  return {
    items: items.map((item) => ({ ...item, group: "thread", on: false })),
    onSelect: async (id: string) => {
      if (id === pin?.id) return void Actions[pin.id](thread);
      if (id === primary?.id) return void Actions[primary.id](thread);
      if (menu.settleSnoozed && id === settle.id) return void Actions.settleThread(thread);
      const rowAction = rowActions.find((action) => action === id);
      if (rowAction) return void run[rowAction]();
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
      if (!current || !live?.primary || live.primary === "unsnoozeThread") {
        alert(m(msg("Could not snooze thread")), m(msg("This action is unavailable.")));
        return;
      }
      await Actions.snoozeThread(current, until);
    },
  };
}
