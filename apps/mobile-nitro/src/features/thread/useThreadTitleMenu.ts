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
import {
  serverEnvironment,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/server.ts";
import { useNowAfter, useThreadListNow } from "../../state/threadList.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { alert, chooseOption } from "../../ui/uikit.ts";
import * as Actions from "../home/threadListActions.ts";
import {
  buildSideChatTitleMenu,
  shouldShowListedThreadTitleMenu,
} from "./sideChatsControl.logic.ts";

const EMPTY_THREADS: ReadonlyArray<EnvironmentThreadShell> = [];

export function useThreadTitleMenu(
  environmentId: EnvironmentId,
  thread: EnvironmentThreadShell | null,
  options?: { readonly inspectorPreview?: boolean },
) {
  const m = useMessages();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const inspectorPreview = options?.inspectorPreview === true;
  const listedThread = shouldShowListedThreadTitleMenu({ thread, inspectorPreview })
    ? thread
    : null;
  const listNow = useThreadListNow(
    listedThread ? [listedThread] : EMPTY_THREADS,
    listedThread !== null,
  );
  const gateNow = useNowAfter(threadTitleDeadline(listedThread));
  const now = new Date(Math.max(Date.parse(listNow), gateNow)).toISOString();
  if (thread?.lineage.sideChat === true) {
    return buildSideChatTitleMenu({
      thread,
      canOperate,
      deleteTitle: m(msg("Delete side chat")),
      onDelete: () => void Actions.confirmDeleteThread(thread),
    });
  }
  if (!listedThread || denied || !config) return undefined;
  const menu = threadTitleActions(listedThread, now);
  if (!menu) return undefined;
  const pin = {
    id: menu.pin,
    title:
      menu.pin === "pinThread"
        ? m(msg({ context: "verb, thread action" })`Pin`)
        : m(msg({ context: "verb, thread action" })`Unpin`),
  };
  const primary = {
    id: menu.primary,
    title:
      menu.primary === "unsnoozeThread"
        ? m(msg("Wake thread"))
        : menu.primary === "unsettleThread"
          ? m(msg({ context: "verb, thread action" })`Un-settle`)
          : m(msg({ context: "verb, thread action" })`Settle`),
  };
  const snooze = { id: "snooze", title: m(msg("Snooze until")) };
  const items = menu.snooze ? [pin, snooze, primary] : [pin, primary];
  return {
    items: items.map(({ id, title }) => ({ id, title, group: "thread", on: false })),
    onSelect: async (id: string) => {
      if (id === pin.id) return void Actions[pin.id](listedThread);
      if (id === primary.id) return void Actions[primary.id](listedThread);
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
        environmentThreadShells.threadShellAtom({ environmentId, threadId: listedThread.id }),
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
