import { useAtomValue } from "@effect/atom-react";
import {
  collectBotOwnedThreadIds,
  createBotEnvironmentAtoms,
  EMPTY_BOT_ENVIRONMENT_OVERVIEW,
  isBotsCapabilityEnabled,
  type BotEnvironmentOverview,
} from "@t3tools/client-runtime/state/bots";
import type {
  BotId,
  BotListInput,
  BotManagedThreadLink,
  BotSummary,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { create } from "zustand";

import { connectionAtomRuntime } from "../connection/runtime";
import { useServerConfigs } from "./entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "./environments";
import { serverEnvironment } from "./server";

export const botsEnvironment = createBotEnvironmentAtoms(connectionAtomRuntime, {
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

const EMPTY_BOT_SUMMARIES: ReadonlyArray<BotSummary> = [];
const EMPTY_THREAD_ID_SET: ReadonlySet<ThreadId> = new Set();

const DEFAULT_ACTIVE_INPUT: BotListInput = { includeArchived: false };
const DEFAULT_ALL_INPUT: BotListInput = { includeArchived: true };
/** Shared by the Bot Mode tree and Projects Mode filtering so both read one cached query per bot. */
export const SIDEBAR_BOT_THREADS_LIMIT = 50;

/** Connected environments whose server exposes the Bots capability. */
export function useBotsEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  const connectedIds = useConnectedEnvironmentIds();
  const configs = useServerConfigs();
  return connectedIds.filter((id) => isBotsCapabilityEnabled(configs.get(id) ?? null));
}

export function usePrimaryBotsEnvironmentId(): EnvironmentId | null {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const botsEnvironmentIds = useBotsEnvironmentIds();
  if (primaryEnvironmentId !== null && botsEnvironmentIds.includes(primaryEnvironmentId)) {
    return primaryEnvironmentId;
  }
  return botsEnvironmentIds[0] ?? null;
}

export function useBotsEnabled(environmentId?: EnvironmentId | null): boolean {
  const botsEnvironmentIds = useBotsEnvironmentIds();
  const singleEnvEnabled = useAtomValue(botsEnvironment.botsEnabledAtom(environmentId ?? null));
  if (environmentId !== undefined) {
    return singleEnvEnabled;
  }
  return botsEnvironmentIds.length > 0;
}

export function useBotSummaries(
  environmentId: EnvironmentId | null,
  includeArchived = false,
): ReadonlyArray<BotSummary> {
  const enabled = useAtomValue(botsEnvironment.botsEnabledAtom(environmentId));
  const summaries = useAtomValue(
    botsEnvironment.summariesAtom(
      enabled ? environmentId : null,
      includeArchived ? DEFAULT_ALL_INPUT : DEFAULT_ACTIVE_INPUT,
    ),
  );
  return enabled ? summaries : EMPTY_BOT_SUMMARIES;
}

/** True until the environment has sent its bot list. */
export function useBotSummariesPending(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(botsEnvironment.summariesPendingAtom(environmentId));
}

export function useBotOverview(
  environmentId: EnvironmentId | null,
  includeArchived = false,
): BotEnvironmentOverview {
  const enabled = useAtomValue(botsEnvironment.botsEnabledAtom(environmentId));
  const overview = useAtomValue(
    botsEnvironment.overviewAtom(
      enabled ? environmentId : null,
      includeArchived ? DEFAULT_ALL_INPUT : DEFAULT_ACTIVE_INPUT,
    ),
  );
  return enabled ? overview : EMPTY_BOT_ENVIRONMENT_OVERVIEW;
}

const botOwnedThreadIdsAcrossEnvsAtom = Atom.family((envIdsKey: string) => {
  const envIds = (envIdsKey.length === 0 ? [] : envIdsKey.split("\n")) as Array<EnvironmentId>;
  if (envIds.length === 0) {
    return Atom.make<ReadonlySet<ThreadId>>(EMPTY_THREAD_ID_SET).pipe(
      Atom.withLabel("web-bots:owned-thread-ids:empty"),
    );
  }
  return Atom.make<ReadonlySet<ThreadId>>((get) => {
    const merged = new Set<ThreadId>();
    for (const environmentId of envIds) {
      const bots = get(botsEnvironment.summariesAtom(environmentId, DEFAULT_ALL_INPUT));
      const links: Array<BotManagedThreadLink> = [];
      for (const bot of bots) {
        if (bot.archivedAt !== null) continue;
        const result = get(
          botsEnvironment.threadsList({
            environmentId,
            input: { botId: bot.id, limit: SIDEBAR_BOT_THREADS_LIMIT },
          }),
        );
        if (AsyncResult.isSuccess(result)) links.push(...result.value.threads);
      }
      const ids = collectBotOwnedThreadIds(bots, links);
      for (const id of ids) {
        merged.add(id);
      }
    }
    return merged.size === 0 ? EMPTY_THREAD_ID_SET : merged;
  }).pipe(Atom.withLabel(`web-bots:owned-thread-ids:${envIdsKey}`));
});

/** Collects threads owned by active bots across all bots-enabled environments for Projects Mode filtering. */
export function useAllBotOwnedThreadIds(): ReadonlySet<ThreadId> {
  const botsEnvironmentIds = useBotsEnvironmentIds();
  const key = botsEnvironmentIds.length === 0 ? "" : [...botsEnvironmentIds].toSorted().join("\n");
  return useAtomValue(botOwnedThreadIdsAcrossEnvsAtom(key));
}

export type BotEditorDialogState =
  | { readonly open: false }
  | {
      readonly open: true;
      readonly mode: "create";
      readonly environmentId: EnvironmentId;
    }
  | {
      readonly open: true;
      readonly mode: "edit";
      readonly environmentId: EnvironmentId;
      readonly botId: BotId;
    };

interface BotEditorDialogStore {
  readonly state: BotEditorDialogState;
  readonly openCreate: (environmentId: EnvironmentId) => void;
  readonly openEdit: (environmentId: EnvironmentId, botId: BotId) => void;
  readonly close: () => void;
}

export const useBotEditorDialogStore = create<BotEditorDialogStore>((set) => ({
  state: { open: false },
  openCreate: (environmentId) => set({ state: { open: true, mode: "create", environmentId } }),
  openEdit: (environmentId, botId) =>
    set({ state: { open: true, mode: "edit", environmentId, botId } }),
  close: () => set({ state: { open: false } }),
}));
