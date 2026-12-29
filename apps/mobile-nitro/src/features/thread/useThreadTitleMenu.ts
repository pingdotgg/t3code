import {
  referenceFromUrl,
  referenceTitle,
  threadReferenceChoices,
} from "@t3tools/client-runtime/composer-reference";
import { insertMessageReference } from "./Composer.tsx";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  threadTitleSnoozes,
  threadTitleActions,
  threadTitleDeadline,
} from "@t3tools/client-runtime/state/thread-list";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { serverEnvironment, useEnvironmentScopeDenied } from "../../state/server.ts";
import { useNowAfter, useThreadListNow } from "../../state/threadList.ts";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads.ts";
import { alert, chooseOption, prompt } from "../../ui/uikit.ts";
import * as Actions from "../home/threadListActions.ts";

export function useThreadTitleMenu(
  environmentId: EnvironmentId,
  thread: EnvironmentThreadShell | null,
) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const summaries = useAtomValue(preferencesAtom, (prefs) => prefs.summarizeRunningCommands);
  const listNow = useThreadListNow(thread ? [thread] : []);
  const gateNow = useNowAfter(threadTitleDeadline(thread));
  const now = new Date(Math.max(Date.parse(listNow), gateNow)).toISOString();
  if (!thread) return undefined;
  const details = { id: "details", title: m(msg("Thread details")), group: "thread", on: false };
  const openDetails = () =>
    navigation.push("ThreadDetails", { environmentId, threadId: thread.id });
  const ports = { id: "ports", title: m(msg("Servers and ports")), group: "thread", on: false };
  const openPorts = () =>
    navigation.push("SystemMonitor", { environmentId, threadId: thread.id, ports: true });
  const commands = {
    id: "summarize-running-commands",
    title: m(msg("Summarize running commands")),
    group: "thread",
    on: summaries,
  };
  const localItems = [details, commands, ports];
  const selectLocal = (id: string) => {
    if (id === commands.id) return savePreferences({ summarizeRunningCommands: !summaries });
    if (id === ports.id) return openPorts();
    if (id === details.id) return openDetails();
  };
  const menu = threadTitleActions(thread, now);
  if (!menu || denied || !config) return { items: localItems, onSelect: selectLocal };
  const pin = {
    id: menu.pin,
    title:
      menu.pin === "pinThread"
        ? m(msg({ context: "verb, thread action" })`Pin`)
        : m(msg({ context: "verb, thread action" })`Unpin`),
  };
  const settle = {
    id: "settleThread",
    title: m(msg({ context: "verb, thread action" })`Settle`),
  };
  const primary = {
    id: menu.primary,
    title:
      menu.primary === "unsnoozeThread"
        ? m(msg("Wake thread"))
        : menu.primary === "unsettleThread"
          ? m(msg({ context: "verb, thread action" })`Un-settle`)
          : settle.title,
  };
  const snooze = { id: "snooze", title: m(msg("Snooze until")) };
  const reference = { id: "reference", title: m(msg("Reference in message")) };
  const items = [
    reference,
    pin,
    ...(menu.snooze ? [snooze] : []),
    primary,
    ...(menu.settleSnoozed ? [settle] : []),
  ];
  return {
    items: [
      ...localItems,
      ...items.map(({ id, title }) => ({ id, title, group: "thread", on: false })),
    ],
    onSelect: async (id: string) => {
      if (localItems.some((item) => item.id === id)) return selectLocal(id);
      if (id === reference.id) {
        const ref = { environmentId, threadId: thread.id };
        const references = threadReferenceChoices({
          thread,
          sideChats: appAtomRegistry.get(environmentThreadShells.sideChatsAtom(ref)),
          descendants: appAtomRegistry.get(environmentThreadShells.descendantSubagentsAtom(ref)),
          subagents:
            appAtomRegistry.get(environmentThreadDetails.subagentsSourceAtom(ref))?.subagents ?? [],
          threads: appAtomRegistry.get(environmentThreadShells.navigationThreadShellsAtom),
        });
        const selected = await chooseOption(reference.title, [
          { title: m(msg("Add link…")), selected: false },
          ...references.map((item) => ({ title: referenceTitle(item), selected: false })),
        ]);
        if (selected === 0) {
          const value = await prompt({
            title: m(msg("Add link")),
            initialValue: "",
            placeholder: m(msg("Paste a URL")),
            confirmText: m(msg("Add")),
          });
          if (value === undefined) return;
          const link = referenceFromUrl(value.trim(), "");
          if (link) insertMessageReference(ref, link);
          else alert(m(msg("Enter a valid web address.")), "");
          return;
        }
        const picked = references[selected - 1];
        if (picked) insertMessageReference(ref, picked);
        return;
      }
      if (id === pin.id) return void Actions[pin.id](thread);
      if (id === primary.id) return void Actions[primary.id](thread);
      if (id === settle.id) return void Actions.settleThread(thread);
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
      const current = appAtomRegistry.get(
        environmentThreadShells.threadShellAtom({ environmentId, threadId: thread.id }),
      );
      const live = current && threadTitleActions(current, new Date().toISOString());
      if (!current || !live || live.primary === "unsnoozeThread") {
        alert(m(msg("Could not snooze thread")), m(msg("This action is unavailable.")));
        return;
      }
      await Actions.snoozeThread(current, until);
    },
  };
}
