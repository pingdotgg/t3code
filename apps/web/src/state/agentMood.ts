import { useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@dume/client-runtime/clock";
import { scopeThreadRef, scopedThreadKey } from "@dume/client-runtime/environment";
import {
  type AgentMoodSummary,
  sameAgentMood,
  summarizeAgentMood,
} from "@dume/client-runtime/state/agent-mood";
import { filterVisibleThreadListThreads } from "@dume/client-runtime/state/thread-list";
import type { EnvironmentId } from "@dume/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { resolveThreadLastVisitedAt } from "../components/Sidebar.logic";
import { useUiStateStore } from "../uiStateStore";
import { environmentShell, liveShellEnvironmentIdsAtom } from "./shell";
import { environmentThreadShells } from "./threads";

const nowMinuteAtom = Atom.make((get) => {
  get.addFinalizer(minuteTick.subscribe(() => get.setSelf(minuteTick.getSnapshot())));
  return minuteTick.getSnapshot();
});

const localLastVisitedAtByIdAtom = Atom.make((get) => {
  get.addFinalizer(
    useUiStateStore.subscribe((state) => get.setSelf(state.threadLastVisitedAtById)),
  );
  return useUiStateStore.getState().threadLastVisitedAtById;
});

/**
 * Live machines, and those that were live until a resync began: a resync takes a moment, and
 * would otherwise read as a disconnect. A lost connection leaves `synchronizing`, and drops out.
 */
const steadyEnvironmentIdsAtom = Atom.make((get): ReadonlySet<EnvironmentId> => {
  const live = get(liveShellEnvironmentIdsAtom);
  const previous = Option.getOrElse(get.self<ReadonlySet<EnvironmentId>>(), () => live);
  const resyncing = [...previous].filter(
    (id) => !live.has(id) && get(environmentShell.statusAtom(id)) === "synchronizing",
  );
  return resyncing.length === 0 ? live : new Set([...live, ...resyncing]);
});

const agentMoodAtom = Atom.make((get): AgentMoodSummary => {
  const localLastVisitedAtById = get(localLastVisitedAtByIdAtom);
  return summarizeAgentMood({
    threads: filterVisibleThreadListThreads(get(environmentThreadShells.quietThreadShellsAtom), {
      delegatedUnderParent: get(environmentThreadShells.delegatedUnderParentAtom),
    }).map((thread) => ({
      ...thread,
      lastVisitedAt: resolveThreadLastVisitedAt(
        thread.lastVisitedAt,
        localLastVisitedAtById[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
      ),
    })),
    liveEnvironmentIds: get(steadyEnvironmentIdsAtom),
    now: `${get(nowMinuteAtom)}Z`,
  });
}).pipe(Atom.withEquality(sameAgentMood), Atom.withLabel("web-agent-mood"));

/** What the agents on every connected machine are doing. Re-renders only when that changes. */
export function useAgentMood(): AgentMoodSummary {
  return useAtomValue(agentMoodAtom);
}
