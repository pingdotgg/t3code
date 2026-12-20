import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { BotTarget } from "@t3tools/client-runtime/state/bot";
import {
  BOT_TOKEN_USAGE_IDLE_POLL_MS,
  BOT_TOKEN_USAGE_POLL_MS,
  botTokenUsageActivity,
  type BotMachineTokenUsageInput,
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
import { pairedBotPeersAtom } from "../../state/bot";
import { orchestrationEnvironment } from "../../state/orchestration";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";

interface PeerTokenUsageSnapshot {
  readonly environmentId: EnvironmentId;
  readonly label: string;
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
    const catalog = get(environmentCatalog.catalogValueAtom);
    return peers.map((peer) => {
      const entry = catalog.entries.get(peer.environmentId);
      const label = entry?.target.label ?? peer.peerLabel ?? peer.environmentId;
      const supported =
        get(serverEnvironment.configValueAtom(peer.environmentId))?.environment.capabilities
          .botTokenUsage === true;
      if (!supported) {
        return {
          environmentId: peer.environmentId,
          label,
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
        supported: true,
        active: activity.active,
        queryAtom,
        result: get(queryAtom),
      };
    });
  }).pipe(Atom.withLabel(`web-paired-bot-token-usage:${environmentId}:${usageWindow}`));
});

export interface BotTokenUsageMachineOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export interface BotTokenUsageMachineFailure {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly error: string;
}

/**
 * The bot room's token usage over `usageWindow`, aggregated across the shown bot and every
 * connected BotSync peer that serves token usage. Re-reads per machine when that machine's bot
 * or delegated runs start or end; with `poll`, also polls while mounted.
 */
export function useBotTokenUsage(
  target: BotTarget,
  usageWindow: BotTokenUsageWindow,
  { poll }: { readonly poll: boolean },
) {
  const registry = useContext(RegistryContext);
  const resolve = useMessages();
  const snapshotsAtom = pairedBotTokenUsageSnapshotsFamily(
    `${target.environmentId}\u0000${target.threadId}\u0000${usageWindow}`,
  );
  const snapshots = useAtomValue(snapshotsAtom);
  const supported = snapshots.some((entry) => entry.supported);
  const active = snapshots.some((entry) => entry.active);
  const isPending = snapshots.some(
    (entry) => entry.queryAtom !== null && entry.result?.waiting === true,
  );

  const sources: BotMachineTokenUsageInput[] = [];
  const machines: BotTokenUsageMachineOption[] = [];
  const failures: BotTokenUsageMachineFailure[] = [];

  for (const entry of snapshots) {
    if (!entry.supported) continue;
    machines.push({ environmentId: entry.environmentId, label: entry.label });
    const data = entry.result === null ? null : AsyncResult.getOrElse(entry.result, () => null);
    if (data !== null) {
      sources.push({
        environmentId: entry.environmentId,
        label: entry.label,
        usage: data,
      });
    } else if (entry.result?._tag === "Failure") {
      failures.push({
        environmentId: entry.environmentId,
        label: entry.label,
        error: formatEnvironmentQueryError(entry.result.cause, resolve),
      });
    }
  }

  const refresh = () => {
    for (const entry of registry.get(snapshotsAtom)) {
      if (entry.queryAtom !== null) registry.refresh(entry.queryAtom);
    }
  };

  const polling = poll && supported;
  const pollMs = active ? BOT_TOKEN_USAGE_POLL_MS : BOT_TOKEN_USAGE_IDLE_POLL_MS;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls connected servers: running counts and the rolling window change without an event
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      for (const entry of registry.get(snapshotsAtom)) {
        if (entry.queryAtom !== null) registry.refresh(entry.queryAtom);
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
