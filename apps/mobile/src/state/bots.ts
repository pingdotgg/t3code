import { useAtomValue } from "@effect/atom-react";
import { createBotEnvironmentAtoms } from "@t3tools/client-runtime/state/bots";
import type { BotListInput, BotSummary, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { filterSidebarThreadsExcludingBots } from "../features/bots/botsModel";
import { serverEnvironment } from "./server";
import { workspaceConnections } from "./workspace";

const EMPTY_BOT_SUMMARIES: ReadonlyArray<BotSummary> = [];
const EMPTY_BOT_THREAD_IDS_BY_ENVIRONMENT: ReadonlyMap<
  EnvironmentId,
  ReadonlySet<ThreadId>
> = new Map();

export const botEnvironment = createBotEnvironmentAtoms(connectionAtomRuntime, {
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

const botsEnabledEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>> = Atom.make((get) => {
  const environments = get(workspaceConnections.environmentsAtom);
  const enabledIds: EnvironmentId[] = [];
  for (const environment of environments) {
    if (!environment.isEnabled || environment.connectionState !== "connected") continue;
    if (get(botEnvironment.botsEnabledAtom(environment.environmentId))) {
      enabledIds.push(environment.environmentId);
    }
  }
  return enabledIds;
}).pipe(Atom.withLabel("mobile:bots-enabled-environment-ids"));

export const anyBotsEnabledAtom: Atom.Atom<boolean> = Atom.make(
  (get) => get(botsEnabledEnvironmentIdsAtom).length > 0,
).pipe(Atom.withLabel("mobile:any-bots-enabled"));

const botMainThreadIdsByEnvironmentAtom: Atom.Atom<
  ReadonlyMap<EnvironmentId, ReadonlySet<ThreadId>>
> = Atom.make((get) => {
  const enabledIds = get(botsEnabledEnvironmentIdsAtom);
  if (enabledIds.length === 0) return EMPTY_BOT_THREAD_IDS_BY_ENVIRONMENT;
  const map = new Map<EnvironmentId, ReadonlySet<ThreadId>>();
  for (const environmentId of enabledIds) {
    const threadIds = get(botEnvironment.botMainThreadIdsAtom(environmentId));
    if (threadIds.size > 0) {
      map.set(environmentId, threadIds);
    }
  }
  return map.size === 0 ? EMPTY_BOT_THREAD_IDS_BY_ENVIRONMENT : map;
}).pipe(Atom.withLabel("mobile:bot-main-thread-ids-by-environment"));

const EMPTY_BOT_LIST_ATOM = Atom.make<ReadonlyArray<BotSummary>>(EMPTY_BOT_SUMMARIES).pipe(
  Atom.withLabel("mobile:bots:summaries:disabled"),
);

export function useAnyBotsEnabled(): boolean {
  return useAtomValue(anyBotsEnabledAtom);
}

export function useBotsEnabledEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return useAtomValue(botsEnabledEnvironmentIdsAtom);
}

export function useEnvironmentBots(
  environmentId: EnvironmentId | null,
  input?: BotListInput,
): ReadonlyArray<BotSummary> {
  const enabled = useAtomValue(botEnvironment.botsEnabledAtom(environmentId));
  return useAtomValue(
    enabled && environmentId !== null
      ? botEnvironment.summariesAtom(environmentId, input)
      : EMPTY_BOT_LIST_ATOM,
  );
}

/** True until the environment has sent its bot list. */
export function useEnvironmentBotsPending(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(botEnvironment.summariesPendingAtom(environmentId));
}

export function useFilterBotOwnedThreads<
  T extends {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly parentThreadId?: ThreadId | null;
  },
>(threads: ReadonlyArray<T>): ReadonlyArray<T> {
  const botThreadIdsByEnvironment = useAtomValue(botMainThreadIdsByEnvironmentAtom);
  return filterSidebarThreadsExcludingBots(threads, botThreadIdsByEnvironment);
}
