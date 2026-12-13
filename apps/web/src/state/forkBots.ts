import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  createForkBotsEnvironmentAtoms,
  decideForkLaunchBot,
  forkLaunchBotHold,
  forkLaunchBotThread,
} from "@t3tools/client-runtime/state/fork-bots";
import {
  type EnvironmentId,
  type ForkBot,
  type ForkBotDraft,
  type ForkBotQuestion,
  type ForkBotQueueEntry,
  ForkBotsListResult,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import { buildThreadRouteParams } from "../threadRoutes";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { Atom, AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";
import { useEffect } from "react";

import {
  FORK_MAKE_BOT_PROMPT,
  forkBotMenuAction,
  type ForkBotMenuState,
} from "../components/threadActionMenu.forkBots";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { connectionAtomRuntime } from "../connection/runtime";
import { m } from "../i18n/messages";
import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";
import { newMessageId } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentCatalog } from "../connection/catalog";
import { usePrimaryEnvironmentId } from "./environments";
import { environmentSummaries } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { catalogIsComplete, expectsPrimaryEnvironment } from "./shell";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";
import { environmentThreadShells, threadEnvironment } from "./threads";
import { useOrchestrationCommand } from "./use-orchestration-command";
import { forkQuestionsPrompt } from "../components/chat/ForkQuestionsButton";
import { resolveBotsSection } from "../components/Sidebar.forkBots.logic";

const botIdsKeyAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const ids = new Set<string>();
    for (const thread of get(environmentThreadShells.threadShellsAtom)) {
      if (thread.environmentId === environmentId && thread.botId) ids.add(thread.botId);
    }
    return [...ids].toSorted().join(",");
  }),
);

const botReportsKeyAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    get(environmentThreadShells.threadShellsAtom)
      .filter((thread) => thread.environmentId === environmentId && thread.botId)
      .map(
        (thread) =>
          // The snoozes too: snoozing or waking an ask leaves `reportedAt` as the bot set it.
          `${thread.id}:${thread.botReport?.reportedAt ?? ""}:${thread.archivedAt === null ? "" : "a"}:${thread.settledOverride ?? ""}:${thread.botReport?.snoozes?.map((snooze) => snooze.until).join("|") ?? ""}`,
      )
      .toSorted()
      .join(","),
  ),
);

// Run boundaries too, so a Comma draft a run wrote shows by the time that run ends.
const inboxEnvironmentIdsAtom = Atom.make((get) =>
  [...new Set(get(environmentThreadShells.threadShellsAtom).map((thread) => thread.environmentId))]
    .toSorted()
    .join(","),
);
// A draft can close after its run ends. Track the latest shell change even
// for idle threads, without building a sorted string of the whole workspace.
const botPickersKeyAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    let latest = "";
    let count = 0;
    const active = [];
    for (const thread of get(environmentThreadShells.threadShellsAtom)) {
      if (thread.environmentId !== environmentId || thread.archivedAt !== null) continue;
      count++;
      if (thread.updatedAt > latest) latest = thread.updatedAt;
      if (thread.hasPendingUserInput || thread.runtime?.activeRunId != null) {
        active.push([
          thread.id,
          thread.updatedAt,
          thread.pendingUserInputAt,
          thread.runtime?.activeRunId,
        ]);
      }
    }
    return JSON.stringify([count, latest, active]);
  }),
);

const forkBotsEnvironment = createForkBotsEnvironmentAtoms(
  connectionAtomRuntime,
  serverEnvironment.settingsValueAtom,
  botIdsKeyAtom,
  botReportsKeyAtom,
  botPickersKeyAtom,
);

/** Every item the environment's bots report for the user, fetched while the queue is shown. */
export function useForkBotQueue(environmentId: EnvironmentId | null) {
  return useEnvironmentQuery(
    environmentId === null ? null : forkBotsEnvironment.queue({ environmentId, input: {} }),
  );
}

const botEnvironmentIdsAtom = Atom.make((get) =>
  [
    ...new Set(
      get(environmentThreadShells.threadShellsAtom).flatMap((thread) =>
        thread.botId ? [thread.environmentId] : [],
      ),
    ),
  ]
    .toSorted()
    .join(","),
);

const botQuestionsAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) => {
    let pending = false;
    const secretThreads: ScopedThreadRef[] = [];
    const questions: Array<ForkBotQuestion & { readonly environmentId: EnvironmentId }> = [];
    const drafts: Array<ForkBotDraft & { readonly environmentId: EnvironmentId }> = [];
    const items: Array<ForkBotQueueEntry & { readonly environmentId: EnvironmentId }> = [];
    for (const id of environmentIds.split(",").filter(Boolean)) {
      const environmentId = id as EnvironmentId;
      const result = get(forkBotsEnvironment.questions({ environmentId, input: {} }));
      pending ||= result._tag === "Initial";
      const value = AsyncResult.getOrElse(result, () => null);
      for (const tid of value?.secretThreads ?? [])
        secretThreads.push(scopeThreadRef(environmentId, tid));
      for (const question of value?.questions ?? []) questions.push({ ...question, environmentId });
      for (const draft of value?.drafts ?? []) drafts.push({ ...draft, environmentId });
      const queue = get(forkBotsEnvironment.queue({ environmentId, input: {} }));
      for (const entry of AsyncResult.getOrElse(queue, () => null)?.entries ?? []) {
        items.push({ ...entry, environmentId });
      }
    }
    return { pending, questions, drafts, items, secretThreads };
  }),
);

/** Every bot thread, keyed `environmentId\nthreadId`, in the order the sidebar lists them fully open. */
const botSidebarOrderAtom = Atom.make((get) => {
  const bots = get(environmentThreadShells.threadShellsAtom).filter(
    (thread) => thread.botId && thread.archivedAt === null,
  );
  const environmentIds = [...new Set(bots.map((thread) => thread.environmentId))]
    .toSorted()
    .join(",");
  const lookup = get(botsLookupAtom(environmentIds));
  const grouping = (thread: EnvironmentThreadShell) =>
    thread.botId ? (lookup.get(forkBotKey(thread.environmentId, thread.botId)) ?? null) : null;
  const { rows } = resolveBotsSection(bots, {
    expanded: true,
    showAll: true,
    routeThreadKey: null,
    // Every bot is listed and none is ordered by its count, so no clock is read here.
    nowMs: 0,
    grouping,
    expandedGroups: new Set(bots.flatMap((thread) => grouping(thread)?.group ?? [])),
  });
  return rows.map((row) => forkBotKey(row.thread.environmentId, row.thread.id)).join(",");
});

const forkBotKey = (environmentId: string, id: string) => `${environmentId}\n${id}`;

/** Reads the environment's pickers and drafts again, after a draft changed under the page. */
export function refreshForkBotQuestions(environmentId: EnvironmentId) {
  appAtomRegistry.refresh(forkBotsEnvironment.questions({ environmentId, input: {} }));
}

/** Every open picker and draft on the bots' threads, every item their reports log, bot metadata, and sidebar order. */
export function useForkBotQuestions() {
  const environmentIds = useAtomValue(inboxEnvironmentIdsAtom);
  const data = useAtomValue(botQuestionsAtom(environmentIds));
  const bots = useAtomValue(botsLookupAtom(environmentIds));
  const sidebarOrder = useAtomValue(botSidebarOrderAtom);
  return { ...data, bots, sidebarOrder: sidebarOrder.split(",").filter(Boolean) };
}

const botsListAtom = (environmentId: EnvironmentId) =>
  forkBotsEnvironment.list({ environmentId, input: {} });

const botsListCacheKey = (environmentId: EnvironmentId) => `t3code:fork-bots:list:${environmentId}`;

// Storage can be full, blocked, or hold an old shape; the cache is only a head start.
const readCachedBots = (environmentId: EnvironmentId) => {
  try {
    return getLocalStorageItem(botsListCacheKey(environmentId), ForkBotsListResult);
  } catch {
    return null;
  }
};
const writeCachedBots = (environmentId: EnvironmentId, list: ForkBotsListResult) => {
  try {
    setLocalStorageItem(botsListCacheKey(environmentId), list, ForkBotsListResult);
  } catch {}
};

/**
 * The environment's bot files, or the last list this device saw until the server first answers,
 * so a launch draws bot groups and icons from the first frame instead of plain rows.
 */
const botsListCachedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ForkBotsListResult | null => {
    const fresh = AsyncResult.getOrElse(get(botsListAtom(environmentId)), () => null);
    if (fresh === null) return readCachedBots(environmentId);
    writeCachedBots(environmentId, fresh);
    return fresh;
  }),
);

const botsListQueryAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): { readonly pending: boolean; readonly data: ForkBotsListResult | null } => {
    const result = get(botsListAtom(environmentId));
    const fresh = AsyncResult.getOrElse(result, () => null);
    if (fresh !== null) {
      writeCachedBots(environmentId, fresh);
      return { pending: false, data: fresh };
    }
    const pending = result._tag === "Initial" || result.waiting;
    return { pending, data: readCachedBots(environmentId) };
  }),
);

const emptyBotsQueryAtom = Atom.make<{
  readonly pending: boolean;
  readonly data: ForkBotsListResult | null;
}>({ pending: false, data: null });

const resolveBotsEnvironmentAtom = Atom.family((preferred: EnvironmentId | null) =>
  Atom.make((get): EnvironmentId | null => {
    const primaryEnvironmentId = get(primaryEnvironmentIdAtom);
    const botEnvIds = get(botEnvironmentIdsAtom).split(",").filter(Boolean) as EnvironmentId[];
    const botEnvSet = new Set(botEnvIds);
    const connectedIds = get(environmentSummaries.connectedEnvironmentIdsAtom);

    const hasConfiguredOrCachedBots = (environmentId: EnvironmentId, checkLiveList: boolean) => {
      const directory = get(serverEnvironment.settingsValueAtom(environmentId))?.forkBotsDirectory;
      if (directory !== undefined && directory.trim() !== "") return true;
      if (botEnvSet.has(environmentId)) return true;
      const list = checkLiveList
        ? get(botsListCachedAtom(environmentId))
        : readCachedBots(environmentId);
      return list !== null && list.bots.length > 0;
    };

    if (preferred !== null && hasConfiguredOrCachedBots(preferred, true)) return preferred;
    if (primaryEnvironmentId !== null && hasConfiguredOrCachedBots(primaryEnvironmentId, true)) {
      return primaryEnvironmentId;
    }
    if (botEnvIds[0] !== undefined) return botEnvIds[0];
    for (const environmentId of connectedIds) {
      if (hasConfiguredOrCachedBots(environmentId, false)) return environmentId;
    }
    return preferred ?? primaryEnvironmentId;
  }),
);

const noBotsAtom = Atom.make<ForkBotsListResult | null>(null);

export function useForkBots(environmentId: EnvironmentId | null) {
  return useAtomValue(environmentId === null ? noBotsAtom : botsListCachedAtom(environmentId));
}

/** Like `useForkBots`, plus whether the server query is still in flight with no answer yet. */
export function useForkBotsQuery(environmentId: EnvironmentId | null) {
  return useAtomValue(
    environmentId === null ? emptyBotsQueryAtom : botsListQueryAtom(environmentId),
  );
}

/**
 * Picks the environment that actually holds bots: `preferred` when it has bots configured or
 * assigned, else primary, else the first connected environment with bots, else `preferred ?? primary`.
 */
export function useForkBotsEnvironmentId(preferred: EnvironmentId | null): EnvironmentId | null {
  return useAtomValue(resolveBotsEnvironmentAtom(preferred));
}

// ponytail: warms only the primary environment's bots for the first Bot menu; a linked one still loads cold.
export function useForkBotsPrefetch() {
  useForkBots(usePrimaryEnvironmentId());
}

export function useForkBot(environmentId: EnvironmentId, botId: string | null) {
  const bots = useForkBots(botId === null ? null : environmentId);
  return bots?.bots.find((bot) => bot.id === botId) ?? null;
}

const botsLookupAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) => {
    const lookup = new Map<string, ForkBot>();
    for (const environmentId of environmentIds.split(",").filter(Boolean)) {
      for (const bot of get(botsListCachedAtom(environmentId as EnvironmentId))?.bots ?? []) {
        lookup.set(`${environmentId}\n${bot.id}`, bot);
      }
    }
    return lookup;
  }),
);

/** Looks up each thread's bot file across the environments these threads live in. */
export function useForkBotsLookup(
  threads: readonly Pick<EnvironmentThreadShell, "environmentId" | "botId">[],
) {
  const environmentIds = [
    ...new Set(threads.flatMap((thread) => (thread.botId ? [thread.environmentId] : []))),
  ]
    .toSorted()
    .join(",");
  const lookup = useAtomValue(botsLookupAtom(environmentIds));
  return (thread: Pick<EnvironmentThreadShell, "environmentId" | "botId">) =>
    thread.botId ? (lookup.get(`${thread.environmentId}\n${thread.botId}`) ?? null) : null;
}

const botNextRunsAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) => {
    const next = new Map<string, string>();
    for (const environmentId of environmentIds.split(",").filter(Boolean)) {
      const tasks = get(
        serverEnvironment.scheduledTasksLive({
          environmentId: environmentId as EnvironmentId,
          input: {},
        }),
      );
      for (const task of AsyncResult.getOrElse(tasks, () => null)?.tasks ?? []) {
        if (!task.enabled || task.threadId === null || task.nextRunAt === null) continue;
        const key = `${environmentId}\n${task.threadId}`;
        const earliest = next.get(key);
        if (earliest === undefined || task.nextRunAt < earliest) next.set(key, task.nextRunAt);
      }
    }
    return next;
  }),
);

/** When each bot thread's schedule runs next: the soonest enabled task bound to that thread. */
export function useForkBotNextRuns(
  threads: readonly Pick<EnvironmentThreadShell, "environmentId" | "id">[],
) {
  const environmentIds = [...new Set(threads.map((thread) => thread.environmentId))]
    .toSorted()
    .join(",");
  const next = useAtomValue(botNextRunsAtom(environmentIds));
  return (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
    next.get(`${thread.environmentId}\n${thread.id}`) ?? null;
}

/** Reading starts the fetch, so a menu opened before the first answer shows bots as loading. */
export function readForkBotMenuState(
  environmentId: EnvironmentId,
  current: string | null,
  threadId?: ThreadId,
): ForkBotMenuState {
  const owned =
    current === null || threadId === undefined ? [] : forkOwnedThreads(environmentId, threadId);
  const settings = appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId));
  if (!settings?.forkBotsDirectory) return { current, list: { directory: null, bots: [] }, owned };
  const list = AsyncResult.getOrElse(appAtomRegistry.get(botsListAtom(environmentId)), () => null);
  return { current, list, owned };
}

/** The open threads a bot thread owns, newest first: what its Threads submenu lists. */
function forkOwnedThreads(environmentId: EnvironmentId, threadId: ThreadId) {
  return appAtomRegistry
    .get(environmentThreadShells.threadShellsAtom)
    .filter(
      (thread) =>
        thread.environmentId === environmentId &&
        thread.ownerBotThreadId === threadId &&
        thread.archivedAt === null,
    )
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .map((thread) => ({ id: thread.id, title: thread.title }));
}

/** Sends `/here` to each bot thread at once, so every bot opens a session; reports failures once. */
export function useStartForkBotSessions() {
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  return async (threads: readonly EnvironmentThreadShell[]) => {
    const results = await Promise.all(
      threads.map((thread) =>
        startTurn({
          environmentId: thread.environmentId,
          input: {
            threadId: thread.id,
            message: {
              messageId: newMessageId(),
              role: "user",
              text: forkQuestionsPrompt(thread.botId),
              attachments: [],
            },
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            dispatchMode: "queue",
          },
        }),
      ),
    );
    const failed = results.filter(
      (result) => result._tag === "Failure" && !isAtomCommandInterrupted(result),
    ).length;
    if (failed > 0) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(
            msg`Couldn't start /here with ${{ count: failed }} of ${{ total: threads.length }} bots`,
          ),
        }),
      );
    }
  };
}

/** Runs a Bot submenu pick and reports a failure as a toast; false for any other menu id. */
export function useForkBotMenuHandler() {
  const navigate = useNavigate();
  const setBot = useOrchestrationCommand(threadEnvironment.setBot, { reportFailure: false });
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  return async (
    target: ScopedThreadRef,
    thread: Pick<EnvironmentThreadShell, "runtimeMode" | "interactionMode" | "botId">,
    menuId: string,
  ) => {
    const action = forkBotMenuAction(menuId, thread.botId);
    if (action === undefined) return false;
    if (action.kind === "ignore") return true;
    const { environmentId, threadId } = target;
    if (action.kind === "open") {
      await navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(
          scopeThreadRef(environmentId, ThreadId.make(action.threadId)),
        ),
      });
      return true;
    }
    const result =
      action.kind === "set"
        ? await setBot({ environmentId, input: { threadId, botId: action.botId } })
        : await startTurn({
            environmentId,
            input: {
              threadId,
              message: {
                messageId: newMessageId(),
                role: "user",
                text: FORK_MAKE_BOT_PROMPT,
                attachments: [],
              },
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
              dispatchMode: "queue",
            },
          });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title:
            action.kind === "set"
              ? m(msg("Failed to change bot"))
              : m(msg`Failed to send ${{ command: FORK_MAKE_BOT_PROMPT }}`),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
        }),
      );
    }
    return true;
  };
}

// Once per app launch: a later visit to the index, after deleting a thread say, starts a draft.
let launchBot: "pending" | "opening" | "done" = "pending";

/**
 * A launch onto the index opens the Chief of staff bot's thread once thread shells load. Returns
 * whether the index should hold its own draft start meanwhile.
 */
export function useForkOpenLaunchBot(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  bootstrapped: boolean,
): boolean {
  const navigate = useNavigate();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const catalogSettled = catalogIsComplete(
    useAtomValue(environmentCatalog.catalogValueAtom),
    expectsPrimaryEnvironment(),
  );
  const target =
    launchBot === "pending" && bootstrapped && catalogSettled
      ? forkLaunchBotThread(threads, primaryEnvironmentId)
      : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- routes the launch once thread shells load
  useEffect(() => {
    const next = decideForkLaunchBot({
      phase: launchBot,
      bootstrapped,
      catalogSettled,
      hasTarget: target !== null,
    });
    if (next !== "opening" || target === null) {
      if (next === "done") launchBot = "done";
      return;
    }
    launchBot = "opening";
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(target.environmentId, target.id)),
      replace: true,
    }).finally(() => {
      launchBot = "done";
    });
  }, [bootstrapped, catalogSettled, navigate, target]);
  return forkLaunchBotHold({
    phase: launchBot,
    bootstrapped,
    catalogSettled,
    hasTarget: target !== null,
  });
}
