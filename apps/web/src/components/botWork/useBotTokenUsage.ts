import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { BotTarget } from "@t3tools/client-runtime/state/bot";
import {
  BOT_TOKEN_USAGE_IDLE_POLL_MS,
  BOT_TOKEN_USAGE_POLL_MS,
  botTokenUsageActivity,
} from "@t3tools/client-runtime/state/bot-token-usage";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import type { BotTokenUsageWindow } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useEffect } from "react";

import { useDescendantSubagentShells, useQuietThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

/**
 * The bot room's token usage over `usageWindow`. It is read again when a run of the bot or of a thread
 * below it starts or ends; with `poll`, also every poll interval while one runs, for the counts
 * running turns report meanwhile.
 */
export function useBotTokenUsage(
  target: BotTarget,
  usageWindow: BotTokenUsageWindow,
  { poll }: { readonly poll: boolean },
) {
  const botRef = scopeThreadRef(target.environmentId, target.threadId);
  const supported =
    useAtomValue(serverEnvironment.configValueAtom(target.environmentId))?.environment.capabilities
      .botTokenUsage === true;
  const botShell = useQuietThreadShell(botRef);
  const subagentShells = useDescendantSubagentShells(botRef);
  const activity = botTokenUsageActivity([
    {
      active: botShell?.runtime?.activeRunId != null,
      endedAtMs: botShell?.latestRun?.completedAt
        ? Date.parse(botShell.latestRun.completedAt)
        : null,
    },
    ...subagentShells.map((shell) => ({
      active: shell.activeRunId !== null,
      endedAtMs: shell.latestRunCompletedAt
        ? DateTime.toEpochMillis(shell.latestRunCompletedAt)
        : null,
    })),
  ]);
  const view = useEnvironmentQuery(
    supported
      ? revisionedQuery(
          orchestrationEnvironment.botTokenUsage({
            environmentId: target.environmentId,
            input: { threadId: target.threadId, window: usageWindow },
          }),
          activity.revision,
        )
      : null,
  );
  const { refresh } = view;
  const polling = poll && supported;
  const pollMs = activity.active ? BOT_TOKEN_USAGE_POLL_MS : BOT_TOKEN_USAGE_IDLE_POLL_MS;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the server: running counts and the rolling window change without an event
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, pollMs);
    return () => clearInterval(timer);
  }, [polling, pollMs, refresh]);
  return { supported, view, active: activity.active };
}
