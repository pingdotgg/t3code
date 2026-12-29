import { minuteTick } from "@t3tools/client-runtime/clock";
import { progressOverview } from "@t3tools/client-runtime/progress-reporter";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { countThreadAttention } from "@t3tools/client-runtime/state/thread-status";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProgressListInput, ProgressListResult } from "@t3tools/contracts/progress";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

const minuteAtom = Atom.make((get) => {
  get.addFinalizer(minuteTick.subscribe(() => get.setSelf(minuteTick.getSnapshot())));
  return minuteTick.getSnapshot();
});

export const noAttentionAtom = Atom.make(null);

export function createSidebarAttentionAtom(shells: {
  quietThreadShellsAtom: Atom.Atom<readonly EnvironmentThreadShell[]>;
  delegatedUnderParentAtom: Atom.Atom<ReadonlySet<string>>;
}) {
  const attention = Atom.make((get) => {
    const delegated = get(shells.delegatedUnderParentAtom);
    const counts = countThreadAttention(
      get(shells.quietThreadShellsAtom),
      `${get(minuteAtom)}:00.000Z`,
      (thread) =>
        !isShownUnderParent(
          { environmentId: thread.environmentId, threadId: thread.id },
          thread.lineage,
          delegated,
        ),
      (thread) => thread.lastVisitedAt ?? undefined,
    );
    return counts.total ? { total: counts.total, done: counts.done, failed: counts.failed } : null;
  });
  return Atom.withEquality(
    attention,
    (a, b) => a?.total === b?.total && a?.done === b?.done && a?.failed === b?.failed,
  );
}

export const noBuildsAtom = Atom.make([]);

export function createBuildsAtom(
  connectedIds: Atom.Atom<readonly EnvironmentId[]>,
  progressTasks: (target: {
    environmentId: EnvironmentId;
    input: ProgressListInput;
  }) => Atom.Atom<AsyncResult.AsyncResult<ProgressListResult, unknown>>,
) {
  const hostTasks = Atom.family((environmentId: EnvironmentId) =>
    Atom.map(progressTasks({ environmentId, input: {} }), (result) =>
      AsyncResult.isSuccess(result) ? result.value.tasks : null,
    ),
  );
  return Atom.make((get) =>
    get(connectedIds).flatMap((environmentId) => {
      const tasks = get(hostTasks(environmentId));
      return tasks?.length ? [{ environmentId, tasks }] : [];
    }),
  );
}

export function activeBuildOverview(
  hosts: readonly ({ environmentId: EnvironmentId } & ProgressListResult)[],
  m: Parameters<typeof progressOverview>[1],
  preferences?: Parameters<typeof progressOverview>[3],
) {
  const groups = hosts.flatMap(({ environmentId, tasks }) => {
    const overview = progressOverview(tasks, m, undefined, preferences);
    return overview.tasks.length ? [{ environmentId, overview }] : [];
  });
  const summary =
    groups.length === 1
      ? groups[0]?.overview
      : groups.length
        ? progressOverview(
            groups.flatMap(({ overview }) => overview.tasks),
            m,
          )
        : null;
  return { groups, summary };
}
