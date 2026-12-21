import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  threadTitleSnoozes,
  threadTitleActions,
  threadTitleDeadline,
} from "@t3tools/client-runtime/state/thread-list";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScopeDenied } from "../../state/server.ts";
import { useNowAfter, useThreadListNow } from "../../state/threadList.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { alert, chooseOption } from "../../ui/uikit.ts";
import * as Actions from "../home/threadListActions.ts";

export function useThreadTitleMenu(
  environmentId: EnvironmentId,
  thread: EnvironmentThreadShell | null,
) {
  const m = useMessages();
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const listNow = useThreadListNow(thread ? [thread] : []);
  const gateNow = useNowAfter(threadTitleDeadline(thread));
  const now = new Date(Math.max(Date.parse(listNow), gateNow)).toISOString();
  if (!thread || denied || !config) return undefined;
  const menu = threadTitleActions(thread, now);
  if (!menu) return undefined;
  const pin =
    menu.pin === "pinThread"
      ? { id: menu.pin, title: m(msg({ context: "verb, thread action" })`Pin`), icon: "pin" }
      : {
          id: menu.pin,
          title: m(msg({ context: "verb, thread action" })`Unpin`),
          icon: "pin.slash",
        };
  const primary = {
    id: menu.primary,
    ...(menu.primary === "unsnoozeThread"
      ? { title: m(msg("Wake thread")), icon: "clock" }
      : menu.primary === "unsettleThread"
        ? {
            title: m(msg({ context: "verb, thread action" })`Un-settle`),
            icon: "arrow.uturn.backward",
          }
        : { title: m(msg({ context: "verb, thread action" })`Settle`), icon: "checkmark" }),
  };
  const snooze = { id: "snooze", title: m(msg("Snooze until")), icon: "clock" };
  const items = menu.snooze ? [pin, snooze, primary] : [pin, primary];
  return {
    items: items.map(({ id, title, icon }) => ({
      id,
      title,
      systemImage: icon,
      group: "thread",
      on: false,
    })),
    onSelect: async (id: string) => {
      if (id === pin.id) return void Actions[pin.id](thread);
      if (id === primary.id) return void Actions[primary.id](thread);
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
