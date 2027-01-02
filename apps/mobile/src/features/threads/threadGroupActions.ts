import {
  groupDraft,
  resolveThreadGroupEdits,
  threadGroupParentOptions,
} from "@t3tools/client-runtime/thread-group-editor";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  buildNewSubgroup,
  buildThreadGroupDissolveChanges,
  canonicalThreadGroupForest,
  threadGroupEditTargets,
  threadGroupName,
} from "@t3tools/client-runtime/state/thread-groups";
import {
  resolveThreadGroupHeadingAction,
  type ThreadGroupHeadingAction,
  type ThreadListGroupHeading,
} from "@t3tools/client-runtime/state/thread-list";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import {
  withExplicitThreadGroupParents,
  type ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import { getMessages, type M, msg, part, plural } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { readEnvironmentScope } from "../../state/session";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import type { BulkThreadListHandlers } from "./ThreadListSelectionBar";

// Native menus and prompts call these outside React, as the web dialog's actions do.

type Thread = EnvironmentThreadShell;
type GroupChange = { readonly thread: Thread; readonly group: ThreadGroup | null };

function liveThreads(): ReadonlyArray<Thread> {
  return appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
}

function liveThread(thread: Thread): Thread {
  return (
    liveThreads().find(
      (row) => row.id === thread.id && row.environmentId === thread.environmentId,
    ) ?? thread
  );
}

function canChange(threads: ReadonlyArray<Thread>, m: M): boolean {
  if (
    threads.every((thread) =>
      readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope),
    )
  )
    return true;
  Dialog.alert(m(msg("Could not update group")), m(msg("This connection cannot change threads.")));
  return false;
}

/**
 * Moves threads into or out of groups, each on its own machine. A thread that changed group
 * since it was read keeps its newer group.
 */
async function setThreadGroups(changes: ReadonlyArray<GroupChange>) {
  const results = await Promise.all(
    changes.map(({ thread, group }) =>
      runAtomCommand(
        appAtomRegistry,
        threadEnvironment.setGroup,
        {
          environmentId: thread.environmentId,
          input: {
            threadId: thread.id,
            group: group ? withExplicitThreadGroupParents(group) : null,
            expectedGroup: thread.group ? withExplicitThreadGroupParents(thread.group) : null,
          },
        },
        { reportFailure: false },
      ),
    ),
  );
  const failures = results.flatMap((result) => (result._tag === "Failure" ? [result] : []));
  if (failures.length === 0) return;
  const m = await getMessages();
  const count = failures.length;
  const error = Cause.squash(failures[0]!.cause);
  Dialog.alert(
    count === results.length
      ? m(msg("Could not update group"))
      : m(
          msg`${plural(
            { count },
            {
              one: part`${{ count }} thread could not be updated`,
              other: part`${{ count }} threads could not be updated`,
            },
          )}`,
        ),
    (error instanceof Error ? errorDisplayMessage(error, m) : null) ??
      m(msg("Check the connection and try again.")),
  );
}

export function joinThreadGroup(input: Thread, groupId: string, m: M) {
  const group = appAtomRegistry
    .get(environmentThreadShells.listedThreadGroupsAtom)
    .find((candidate) => candidate.id === groupId);
  if (!group) return;
  const thread = liveThread(input);
  if (thread.group?.id === group.id || !canChange([thread], m)) return;
  void setThreadGroups([{ thread, group }]);
}

export function removeThreadFromGroup(input: Thread, m: M) {
  const thread = liveThread(input);
  if (!thread.group || !canChange([thread], m)) return;
  void setThreadGroups([{ thread, group: null }]);
}

/** Asks for a name. Typing the name of a listed group joins it. */
export function addThreadToNewGroup(input: Thread, m: M) {
  // Read before prompting so a move synced while the prompt is open is refused, not overwritten.
  const thread = liveThread(input);
  if (!canChange([thread], m)) return;
  Dialog.prompt({
    title: m(msg("New group")),
    message: m(msg("Threads in a group list together, also across projects and machines.")),
    placeholder: m(msg("Group name")),
    initialValue: "",
    confirmText: m(msg({ context: "verb, creates a thread group" })`Create`),
    onConfirm: (value) => {
      const name = threadGroupName(value);
      if (name === null) return;
      // Match only offered groups so typing a name cannot silently reopen a settled group.
      const group = appAtomRegistry
        .get(environmentThreadShells.listedThreadGroupsAtom)
        .find((listed) => listed.name.toLowerCase() === name.toLowerCase()) ?? {
        id: uuidv4(),
        name,
      };
      if (thread.group?.id === group.id) return;
      void setThreadGroups([{ thread, group }]);
    },
  });
}

export function threadGroupDraft(group: ThreadGroup) {
  return groupDraft(group, liveThreads());
}

export function threadGroupParentChoices(groupId: string) {
  return threadGroupParentOptions(groupId, liveThreads());
}

export function editThreadGroup(draft: ReturnType<typeof threadGroupDraft>, m: M): boolean {
  const result = resolveThreadGroupEdits(draft, liveThreads());
  if (!result.ok) {
    if (result.reason === "invalid-parent") {
      Dialog.alert(
        m(msg("Could not update group")),
        m(msg("The selected parent group is no longer valid. Choose another parent group.")),
      );
    }
    return false;
  }
  const targets = result.changes.map(({ thread }) => thread);
  if (targets.length === 0) return true;
  if (!canChange(targets, m)) return false;
  void setThreadGroups(result.changes);
  return true;
}

export function createThreadSubgroup(
  parentGroup: ThreadGroup,
  projectRef: ScopedProjectRef,
  onNewThreadInGroup: (group: ThreadGroup, projectRef: ScopedProjectRef) => void,
  m: M,
) {
  Dialog.prompt({
    title: m(msg("New subgroup")),
    message: m(msg`Inside ${{ name: parentGroup.name }}`),
    placeholder: m(msg("Subgroup name")),
    initialValue: "",
    confirmText: m(msg({ context: "verb, creates a thread group" })`Create`),
    onConfirm: (value) => {
      const name = threadGroupName(value);
      if (name === null) return;
      const liveParent = canonicalThreadGroupForest(
        liveThreads().filter((thread) => thread.archivedAt === null),
      ).get(parentGroup.id)?.group;
      if (!liveParent) {
        Dialog.alert(
          m(msg("Could not update group")),
          m(msg("The selected parent group is no longer valid. Choose another parent group.")),
        );
        return;
      }
      const subgroup = buildNewSubgroup(liveParent, { id: uuidv4(), name });
      onNewThreadInGroup(subgroup, projectRef);
    },
  });
}

export function ungroupThreadGroup(group: ThreadGroup, m: M) {
  if (!canChange(threadGroupEditTargets(liveThreads(), group.id), m)) return;
  const hasParent = (group.parents?.length ?? 0) > 0;
  Dialog.confirm({
    title: m(msg`Ungroup ${{ name: group.name }}?`),
    message: hasParent
      ? m(msg("Threads and subgroups move up to the parent group."))
      : m(msg("Threads stay in their current lists.")),
    confirmText: m(msg("Ungroup threads")),
    onConfirm: () => {
      const changes = buildThreadGroupDissolveChanges(liveThreads(), group.id, {
        includeArchived: true,
      });
      const targets = changes.map(({ thread }) => thread);
      if (targets.length === 0 || !canChange(targets, m)) return;
      void setThreadGroups(changes);
    },
  });
}

export type ThreadGroupHeadingChoice =
  | Exclude<ThreadGroupHeadingAction, "snooze">
  | { readonly snoozedUntil: string };

/** A group heading's Pin, Settle, Snooze and Wake run the bulk thread actions on its threads. */
export function runThreadGroupHeadingAction(
  heading: ThreadListGroupHeading,
  choice: ThreadGroupHeadingChoice,
  actions: Pick<
    BulkThreadListHandlers,
    | "pinThreads"
    | "unpinThreads"
    | "settleThreads"
    | "unsettleThreads"
    | "snoozeThreads"
    | "unsnoozeThreads"
  >,
  m: M,
) {
  const plan = resolveThreadGroupHeadingAction({
    heading,
    action: typeof choice === "string" ? choice : "snooze",
    threads: liveThreads(),
    now: new Date().toISOString(),
  });
  switch (plan.kind) {
    case "pin":
      return void actions.pinThreads(plan.threads);
    case "unpin":
      return void actions.unpinThreads(plan.threads);
    case "settle":
      return void actions.settleThreads(plan.threads);
    case "unsettle":
      return void actions.unsettleThreads(plan.threads);
    case "unsnooze":
      return void actions.unsnoozeThreads(plan.threads);
    case "snooze":
      if (typeof choice !== "string") void actions.snoozeThreads(plan.threads, choice.snoozedUntil);
      return;
    case "cannot-snooze":
      Dialog.alert(m(msg("Could not snooze group")), m(plan.reason));
  }
}
