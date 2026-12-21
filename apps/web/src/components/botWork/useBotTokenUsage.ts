import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { BotTarget } from "@t3tools/client-runtime/state/bot";
import {
  BOT_TOKEN_USAGE_IDLE_POLL_MS,
  BOT_TOKEN_USAGE_POLL_MS,
  assemblePairedBotTokenUsage,
  botTokenUsageActivity,
  type BotTokenUsageMachineFailure,
  type BotTokenUsageMachineOption,
} from "@t3tools/client-runtime/state/bot-token-usage";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import type {
  BotTokenUsage,
  BotTokenUsageWindow,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMessages } from "gt-react";
import { useContext, useEffect } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { useNowMinute } from "../../hooks/useNowMinute";
import {
  connectedEnvironmentIdsAtom,
  pairedBotPeersAtom,
  pairedBotPeerWorkSnapshotsAtom,
} from "../../state/bot";
import { orchestrationEnvironment } from "../../state/orchestration";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";

interface PeerTokenUsageSnapshot {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly supported: boolean;
  readonly active: boolean;
  readonly queryAtom: Atom.Atom<AsyncResult.AsyncResult<BotTokenUsage, unknown>> | null;
  readonly result: AsyncResult.AsyncResult<BotTokenUsage, unknown> | null;
}

const pairedBotTokenUsageSnapshotsFamily = Atom.family((key: string) => {
  const [environmentId, threadId, usageWindow] = key.split("\u0000") as [
    EnvironmentId,
    ThreadId,
    BotTokenUsageWindow,
  ];
  const target: BotTarget = { environmentId, threadId };
  return Atom.make((get): ReadonlyArray<PeerTokenUsageSnapshot> => {
    const peers = get(pairedBotPeersAtom(target));
    const connectedIds = get(connectedEnvironmentIdsAtom);
    const catalog = get(environmentCatalog.catalogValueAtom);
    return peers.map((peer) => {
      const entry = catalog.entries.get(peer.environmentId);
      const label = entry?.target.label ?? peer.peerLabel ?? peer.environmentId;
      const connected = connectedIds.has(peer.environmentId);
      const supported =
        get(serverEnvironment.configValueAtom(peer.environmentId))?.environment.capabilities
          .botTokenUsage === true;
      if (!supported) {
        return {
          environmentId: peer.environmentId,
          label,
          connected,
          supported: false,
          active: false,
          queryAtom: null,
          result: null,
        };
      }
      const ref = { environmentId: peer.environmentId, threadId: peer.threadId };
      const botShell = get(environmentThreadShells.quietThreadShellAtom(ref));
      const subagentShells = get(environmentThreadShells.descendantSubagentsAtom(ref));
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
      const queryAtom = revisionedQuery(
        orchestrationEnvironment.botTokenUsage({
          environmentId: peer.environmentId,
          input: { threadId: peer.threadId, window: usageWindow },
        }),
        activity.revision,
      );
      return {
        environmentId: peer.environmentId,
        label,
        connected,
        supported: true,
        active: connected && activity.active,
        queryAtom,
        result: get(queryAtom),
      };
    });
  }).pipe(Atom.withLabel(`web-paired-bot-token-usage:${environmentId}:${usageWindow}`));
});

export type { BotTokenUsageMachineFailure, BotTokenUsageMachineOption };

/**
 * The bot room's token usage over `usageWindow`, aggregated across the shown bot, connected
 * BotSync peers, and cached finished-turn snapshots for offline paired peers. Re-reads per
 * machine when that machine's bot or delegated runs start or end; with `poll`, also polls while mounted.
 */
export function useBotTokenUsage(
  target: BotTarget,
  usageWindow: BotTokenUsageWindow,
  { poll }: { readonly poll: boolean },
) {
  const registry = useContext(RegistryContext);
  const resolve = useMessages();
  const nowMinute = useNowMinute();
  const snapshotsAtom = pairedBotTokenUsageSnapshotsFamily(
    `${target.environmentId}\u0000${target.threadId}\u0000${usageWindow}`,
  );
  const snapshots = useAtomValue(snapshotsAtom);
  const peerWorkSnapshots = useAtomValue(pairedBotPeerWorkSnapshotsAtom(target));
  const { supported, active, isPending, sources, machines, failures } = assemblePairedBotTokenUsage(
    {
      entries: snapshots.map((entry) => ({
        environmentId: entry.environmentId,
        label: entry.label,
        connected: entry.connected,
        supported: entry.supported,
        active: entry.active,
        waiting: entry.queryAtom !== null && entry.result?.waiting === true,
        data: entry.result === null ? null : AsyncResult.getOrElse(entry.result, () => null),
        failure:
          entry.result?._tag === "Failure" ? { _tag: "some", error: entry.result.cause } : null,
      })),
      peerWorkSnapshots,
      usageWindow,
      fallbackNowIso: `${nowMinute}:00.000Z`,
      formatError: (cause) => formatEnvironmentQueryError(cause, resolve),
    },
  );

  const refresh = () => {
    for (const entry of registry.get(snapshotsAtom)) {
      if (entry.connected && entry.queryAtom !== null) registry.refresh(entry.queryAtom);
    }
  };

  const polling = poll && snapshots.some((entry) => entry.connected && entry.supported);
  const pollMs = active ? BOT_TOKEN_USAGE_POLL_MS : BOT_TOKEN_USAGE_IDLE_POLL_MS;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls connected servers: running counts and the rolling window change without an event
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      for (const entry of registry.get(snapshotsAtom)) {
        if (entry.connected && entry.queryAtom !== null) registry.refresh(entry.queryAtom);
      }
    }, pollMs);
    return () => clearInterval(timer);
  }, [polling, pollMs, registry, snapshotsAtom]);

  return {
    supported,
    active,
    isPending,
    sources,
    machines,
    failures,
    refresh,
  };
}
