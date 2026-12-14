import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  resolveThreadListV2SnoozeMenuSelection,
  resolveThreadListV2SnoozePresets,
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
  const presets = config.settings.snoozePresets;
  const triage = threadTitleActions(thread, now);
  if (!triage) return undefined;

  const primary =
    triage.primary === "unsnooze"
      ? { id: "unsnooze", title: m(msg("Wake thread")), run: Actions.unsnoozeThread }
      : triage.primary === "unsettle"
        ? {
            id: "unsettle",
            title: m(msg({ context: "verb, thread action" })`Un-settle`),
            run: Actions.unsettleThread,
          }
        : {
            id: "settle",
            title: m(msg({ context: "verb, thread action" })`Settle`),
            run: Actions.settleThread,
          };
  const snooze = { id: "snooze", title: m(msg("Snooze until")) };
  const items = triage.secondary ? [snooze, primary] : [primary];
  return {
    items: items.map(({ id, title }) => ({ id, title, group: "thread", on: false })),
    onSelect: async (id: string) => {
      if (id === primary.id) return void primary.run(thread);
      if (id !== snooze.id || !triage.secondary) return;
      // Another client can schedule recovery while the native picker is open.
      const snoozeIfAvailable = async (until: string) => {
        const current = appAtomRegistry.get(
          environmentThreadShells.threadShellAtom({ environmentId, threadId: thread.id }),
        );
        const actions = current && threadTitleActions(current, new Date().toISOString());
        if (!current || !actions || actions.primary === "unsnooze") {
          alert(m(msg("Could not snooze thread")), m(msg("This action is unavailable.")));
          return;
        }
        // The shared action explains pending requests and turns that are still starting.
        await Actions.snoozeThread(current, until);
      };
      const shown = resolveThreadListV2SnoozePresets(
        {
          secondary: "snooze",
          now: new Date().toISOString(),
          presets,
        },
        m,
      );
      const index = await chooseOption(snooze.title, [
        ...shown.map((preset) => ({
          title: [preset.label, preset.whenLabel].filter(Boolean).join(" · "),
          selected: false,
        })),
        { title: m(msg({ context: "custom snooze time" })`Custom…`), selected: false },
      ]);
      if (index === shown.length) {
        const until = await Actions.chooseCustomSnooze();
        if (until) await snoozeIfAvailable(until);
        return;
      }
      const preset = shown[index];
      if (!preset) return;
      const selection = resolveThreadListV2SnoozeMenuSelection({
        event: `snooze:${preset.id}`,
        displayedPresets: shown,
        now: new Date(),
        presets,
        resolve: m,
      });
      if (selection._tag === "selected") {
        await snoozeIfAvailable(selection.preset.snoozedUntil);
      } else {
        alert(
          m(msg("Could not snooze thread")),
          m(msg("That snooze time has passed. Choose another time.")),
        );
      }
    },
  };
}
