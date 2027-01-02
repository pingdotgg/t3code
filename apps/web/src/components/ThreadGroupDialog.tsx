import { useAtomValue } from "@effect/atom-react";
import { randomUUID } from "../lib/utils";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  buildNewSubgroup,
  buildThreadGroupDissolveChanges,
  buildThreadGroupEditChanges,
  canReparentThreadGroup,
  canonicalThreadGroupForest,
  currentThreadGroup,
  listedThreadGroups,
  searchableThreadGroups,
  threadGroupBreadcrumb,
  threadGroupIcons,
  threadGroupName,
  threadGroupSearch,
  type CanonicalThreadGroup,
} from "@t3tools/client-runtime/state/thread-groups";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import {
  normalizeThreadGroup,
  sameThreadGroupIdentity,
  threadGroupContainsId,
  threadGroupParentId,
  withExplicitThreadGroupParents,
  type ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { FolderPlusIcon, ListTreeIcon } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { create } from "zustand";

import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentThreadGroupsEnabled, readThreadShells } from "../state/entities";
import { environmentThreadShells, threadEnvironment, threadFamilies } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { textDirection } from "../textDirection";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { DialogWindow } from "./DialogWindow";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { toastManager } from "./ui/toast";
import { ThreadGroupIcon } from "./ProjectFavicon";

// The full Lucide set loads only when a group is edited.
const GroupIconEditor = lazy(() => import("./ThreadGroupIconEditor"));

const NO_PARENT_VALUE = ":none";

type Thread = EnvironmentThreadShell;
type Request =
  | { kind: "add"; threads: readonly Thread[] }
  | { kind: "rename" | "dissolve"; threads: readonly Thread[]; group: ThreadGroup }
  | {
      kind: "create-subgroup";
      parentGroup: ThreadGroup;
      threads: readonly Thread[];
      onStartNewThreadInSubgroup?: ((subgroup: ThreadGroup) => void) | undefined;
    };

const useRequest = create<{ request: (Request & { key: string }) | null }>(() => ({
  request: null,
}));
export function openThreadGroupDialog(request: Request) {
  useRequest.setState({ request: { ...request, key: randomUUID() } });
}

export function ThreadGroupDialogHost() {
  const request = useRequest((s) => s.request);
  if (!request) return null;
  const close = () => {
    if (useRequest.getState().request === request) useRequest.setState({ request: null });
  };
  return (
    <DialogWindow key={request.key} onWindowClosed={close}>
      <ThreadGroupDialog request={request} close={close} />
    </DialogWindow>
  );
}

type GroupChange = { readonly thread: Thread; readonly group: ThreadGroup | null };

/** The changes that take each grouped thread out of its group. */
export function ungrouped(threads: readonly Thread[]): GroupChange[] {
  return threads.flatMap((thread) => (thread.group ? [{ thread, group: null }] : []));
}

/**
 * The groups a menu offers for `threads`, by name: each unsettled group that does not hold all
 * of them.
 * Null when a thread's machine has Thread groups off, so the menu has no group items.
 */
export function joinableGroups(threads: readonly Thread[]): ThreadGroup[] | null {
  if (!threads.every((thread) => readEnvironmentThreadGroupsEnabled(thread.environmentId)))
    return null;
  return appAtomRegistry
    .get(environmentThreadShells.listedThreadGroupsAtom)
    .filter((group) => threads.some((thread) => thread.group?.id !== group.id));
}

/**
 * Moves threads into or out of groups, each on its own environment. A thread that changed group
 * since the caller read it keeps its newer group. Returns the failed threads and their errors.
 */
export function useSetThreadGroups() {
  const gt = useGT();
  const m = useMessages();
  const setGroup = useOrchestrationCommand(threadEnvironment.setGroup, { reportFailure: false });
  return async (changes: readonly GroupChange[]) => {
    const results = await Promise.all(
      changes.map(({ thread, group }) =>
        setGroup({
          environmentId: thread.environmentId,
          input: {
            threadId: thread.id,
            group: group ? withExplicitThreadGroupParents(group) : null,
            expectedGroup: thread.group ? withExplicitThreadGroupParents(thread.group) : null,
          },
        }),
      ),
    );
    const failed = changes.flatMap(({ thread }, index) => {
      const result = results[index];
      if (result?._tag !== "Failure") return [];
      const error = squashAtomCommandFailure(result);
      const conflict =
        error instanceof Error && error.message.startsWith("The thread group changed.");
      const message = thrownErrorMessage(error, m) ?? gt`Check the connection and try again.`;
      return [{ index, thread, conflict, message }];
    });
    if (failed.length > 0) {
      const conflict = failed.find((failure) => failure.conflict);
      const other = failed.find((failure) => !failure.conflict);
      toastManager.add({
        type: "error",
        title: gt`Some threads could not be updated`,
        description: [conflict?.message, other?.message].filter(Boolean).join(" "),
      });
    }
    return failed;
  };
}

const searchableGroupsAtom = Atom.make((get) =>
  searchableThreadGroups(get(environmentThreadShells.listedThreadGroupsAtom)),
);
const EMPTY_SEARCHABLE_GROUPS_ATOM = Atom.make<Atom.Type<typeof searchableGroupsAtom>>([]);
const ZERO_MEMBER_COUNT_ATOM = Atom.make(0);

const activeThreadGroupForestAtom = Atom.make((get) =>
  canonicalThreadGroupForest(
    get(environmentThreadShells.threadShellsAtom).filter((thread) => thread.archivedAt === null),
  ),
);
const EMPTY_FOREST_ATOM = Atom.make<ReadonlyMap<string, CanonicalThreadGroup>>(new Map());

const visibleThreadsAtom = Atom.make((get) =>
  filterVisibleThreadListThreads(get(environmentThreadShells.threadShellsAtom), {
    delegatedUnderParent: get(environmentThreadShells.delegatedUnderParentAtom),
  }),
);

const visibleGroupMemberCountAtom = Atom.family((groupId: string) =>
  Atom.make(
    (get) =>
      get(visibleThreadsAtom).filter((thread) => threadGroupContainsId(thread.group, groupId))
        .length,
  ),
);

function threadKey(thread: Thread) {
  return `${thread.environmentId}:${thread.id}`;
}

function initialParentGroupFor(group: ThreadGroup, shells: readonly Thread[]): ThreadGroup | null {
  const forest = canonicalThreadGroupForest(shells.filter((thread) => thread.archivedAt === null));
  const canonicalNode = forest.get(group.id);
  const canonicalParentId = canonicalNode ? canonicalNode.parentId : threadGroupParentId(group);
  if (canonicalParentId === null) return null;
  const canonicalParent = forest.get(canonicalParentId)?.group;
  if (canonicalParent) return canonicalParent;
  const parents = group.parents;
  if (!parents || parents.length === 0) return null;
  const immediate = parents.at(-1)!;
  return normalizeThreadGroup({
    ...immediate,
    ...(parents.length > 1 ? { parents: parents.slice(0, -1) } : {}),
  });
}

// The server's row. The shown one already has the group a save in flight asks for.
function serverThread(get: <A>(atom: Atom.Atom<A>) => A, { environmentId, id }: Thread) {
  return get(threadFamilies.snapshotAtom(environmentId))?.threads.find((t) => t.id === id);
}

// A partially created group may be settled or still in flight. Respect a subsequent rename.
const createdGroupsAtom = Atom.family((created: readonly ThreadGroup[]) =>
  Atom.make((get) => {
    const previous = Option.getOrElse(get.self<readonly ThreadGroup[]>(), () => created);
    const environmentIds = [...enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))];
    const liveThreads = environmentIds.flatMap((id) =>
      (get(threadFamilies.snapshotAtom(id))?.threads ?? []).filter(
        (thread) => thread.archivedAt === null && thread.group != null,
      ),
    );
    return previous.map((group) => {
      const members = liveThreads.filter((thread) => threadGroupContainsId(thread.group, group.id));
      if (members.length === 0) return group;
      return canonicalThreadGroupForest(members).get(group.id)?.group ?? group;
    });
  }),
);

type PendingThread = { thread: Thread; conflict: boolean };

// The conflict can arrive before the shell update. Capture only the first move so a later
// change while the dialog is open still fails the next membership check.
const pendingThreadsAtom = Atom.family((failed: readonly PendingThread[]) =>
  Atom.make((get) => {
    const previous = Option.getOrElse(get.self<readonly PendingThread[]>(), () => failed);
    return previous.map((entry) => {
      if (!entry.conflict) return entry;
      const { thread } = entry;
      const current = serverThread(get, thread);
      // A missing row is not a move. It returns when the thread leaves the archive.
      if (!current || sameThreadGroupIdentity(current.group, thread.group)) {
        return entry;
      }
      return { thread: { ...thread, group: current.group }, conflict: false };
    });
  }),
);

type GroupUpdateFailure = {
  readonly index: number;
  readonly thread: Thread;
  readonly conflict: boolean;
  readonly message: string;
};

export function ThreadGroupDialog({
  request,
  close,
  shells,
  setGroups: setGroupsOverride,
}: {
  request: Request;
  close: () => void;
  shells?: readonly Thread[] | undefined;
  setGroups?:
    | ((changes: readonly GroupChange[]) => Promise<readonly GroupUpdateFailure[]>)
    | undefined;
}) {
  const gt = useGT();
  const atomListedGroups = useAtomValue(
    request.kind === "add" && !shells ? searchableGroupsAtom : EMPTY_SEARCHABLE_GROUPS_ATOM,
  );
  const atomForest = useAtomValue(
    request.kind === "rename" && !shells ? activeThreadGroupForestAtom : EMPTY_FOREST_ATOM,
  );
  const atomMemberCount = useAtomValue(
    request.kind === "rename" && !shells
      ? visibleGroupMemberCountAtom(request.group.id)
      : ZERO_MEMBER_COUNT_ATOM,
  );
  const listedGroups = shells
    ? request.kind === "add"
      ? searchableThreadGroups(listedThreadGroups(shells))
      : []
    : atomListedGroups;
  const forest = shells
    ? request.kind === "rename"
      ? canonicalThreadGroupForest(shells.filter((thread) => thread.archivedAt === null))
      : new Map<string, CanonicalThreadGroup>()
    : atomForest;
  const memberCount = shells
    ? request.kind === "rename"
      ? shells.filter(
          (thread) =>
            thread.archivedAt === null && threadGroupContainsId(thread.group, request.group.id),
        ).length
      : 0
    : atomMemberCount;
  const [name, setName] = useState(request.kind === "rename" ? request.group.name : "");
  // The heading may miss the icon when a filter hides the member that holds it.
  const [icon, setIcon] = useState<ThreadGroup["icon"] | null>(() =>
    request.kind === "rename"
      ? (request.group.icon ?? threadGroupIcons(shells ?? readThreadShells()).get(request.group.id))
      : undefined,
  );
  const [renameParentGroup, setRenameParentGroup] = useState<ThreadGroup | null>(() =>
    request.kind === "rename"
      ? initialParentGroupFor(request.group, shells ?? readThreadShells())
      : null,
  );
  const [renameParentChanged, setRenameParentChanged] = useState(false);
  const [addParentGroupId, setAddParentGroupId] = useState<string | null>(null);
  const [selectedThreadKeys, setSelectedThreadKeys] = useState<readonly string[]>([]);
  const [createdSubgroup, setCreatedSubgroup] = useState<ThreadGroup | null>(null);
  const [busy, setBusy] = useState(false);
  // A new group is in the list before the reply, but the dialog that makes it must not offer it.
  const [groups, setOfferedGroups] = useState(listedGroups);
  if (!busy && groups !== listedGroups) setOfferedGroups(listedGroups);
  const [failedThreads, setFailedThreads] = useState<readonly PendingThread[]>([]);
  const pending = useAtomValue(pendingThreadsAtom(failedThreads));
  const [created, setCreated] = useState<readonly ThreadGroup[]>([]);
  const retryGroups = useAtomValue(createdGroupsAtom(created));
  const defaultSetGroups = useSetThreadGroups();
  const setGroups = setGroupsOverride ?? defaultSetGroups;
  const currentShells = () => shells ?? readThreadShells();

  const pendingThreads =
    pending.length > 0 ? pending.map((entry) => entry.thread) : request.threads;
  const removing = request.kind === "dissolve";
  const creatingSubgroup = request.kind === "create-subgroup";
  const groupName = threadGroupName(name);
  const addParentGroup =
    request.kind === "add" && addParentGroupId !== null
      ? (groups.find((entry) => entry.group.id === addParentGroupId)?.group ?? null)
      : null;

  const normalizedLowerName = groupName?.toLowerCase() ?? null;
  const selectedAddParentId = addParentGroup?.id ?? null;
  const matchesNamedGroup = (
    group: ThreadGroup,
    lowercaseName: string,
    lowercaseBreadcrumb: string | null,
  ) => {
    if (normalizedLowerName === null) return false;
    if (selectedAddParentId !== null) {
      return (
        threadGroupParentId(group) === selectedAddParentId && lowercaseName === normalizedLowerName
      );
    }
    return (
      (threadGroupParentId(group) === null && lowercaseName === normalizedLowerName) ||
      lowercaseBreadcrumb === normalizedLowerName
    );
  };
  // Only groups created by this dialog can be retried outside the list of offered groups.
  const namedGroup =
    request.kind === "add"
      ? (groups.find((entry) =>
          matchesNamedGroup(entry.group, entry.lowercaseName, entry.lowercaseBreadcrumb),
        )?.group ??
        retryGroups.find((group) =>
          matchesNamedGroup(
            group,
            group.name.toLowerCase(),
            group.parents?.length ? threadGroupBreadcrumb(group).toLowerCase() : null,
          ),
        ))
      : undefined;
  const matchesSearch = threadGroupSearch(groupName ?? "");

  const renameParentOptions =
    request.kind === "rename"
      ? [...forest.values()]
          .filter((candidate) => canReparentThreadGroup(forest, request.group.id, candidate.id))
          .sort((a, b) => a.breadcrumb.localeCompare(b.breadcrumb))
      : undefined;
  const resolvedRenameParent = renameParentGroup
    ? (forest.get(renameParentGroup.id)?.group ?? renameParentGroup)
    : null;

  const selectedSubgroupThreads =
    request.kind === "create-subgroup"
      ? pendingThreads.filter((thread) => selectedThreadKeys.includes(threadKey(thread)))
      : [];

  const toggleSubgroupThread = (key: string, checked: boolean) => {
    setSelectedThreadKeys((prev) =>
      checked ? (prev.includes(key) ? prev : [...prev, key]) : prev.filter((id) => id !== key),
    );
  };

  const applyAdd = async (target: ThreadGroup) => {
    setBusy(true);
    const targets = pendingThreads;
    // A thread may move away and back while another server is still saving.
    const attempt = pendingThreadsAtom(targets.map((thread) => ({ thread, conflict: true })));
    // A new group can be renamed and hidden before the last server replies.
    const creating =
      targets.length > 1 &&
      !groups.some((g) => g.group.id === target.id) &&
      !retryGroups.some((g) => g.id === target.id)
        ? createdGroupsAtom([target, ...retryGroups])
        : undefined;
    const releaseCreated = creating && appAtomRegistry.mount(creating);
    const release = appAtomRegistry.mount(attempt);
    const failed = await setGroups(targets.map((thread) => ({ thread, group: target })));
    const duringSave = appAtomRegistry.get(attempt);
    const observed = creating && appAtomRegistry.get(creating);
    releaseCreated?.();
    release();
    if (failed.length === 0) {
      close();
      return;
    }
    if (observed && failed.length < targets.length) setCreated(observed);
    setFailedThreads(
      failed.map((failure) => {
        const firstMove = duringSave[failure.index];
        if (!failure.conflict || !firstMove || firstMove.conflict) return failure;
        const { thread } = failure;
        const current = serverThread((atom) => appAtomRegistry.get(atom), thread);
        // Only a return to the submitted membership supersedes the first move.
        return current && sameThreadGroupIdentity(current.group, thread.group)
          ? { thread, conflict: false }
          : firstMove;
      }),
    );
    setBusy(false);
  };

  const applyChanges = async (changes: readonly GroupChange[]) => {
    setBusy(true);
    const failed = await setGroups(changes);
    if (failed.length === 0) {
      close();
      return;
    }
    setBusy(false);
  };

  const applyCreateSubgroup = async (nextName: string) => {
    if (request.kind !== "create-subgroup") return;
    const liveShells = currentShells().filter((thread) => thread.archivedAt === null);
    let subgroup: ThreadGroup;
    if (createdSubgroup !== null) {
      subgroup = currentThreadGroup(createdSubgroup, liveShells);
    } else {
      const liveParent = canonicalThreadGroupForest(liveShells).get(request.parentGroup.id)?.group;
      if (!liveParent) {
        toastManager.add({
          type: "error",
          title: gt`Could not move group`,
          description: gt`The selected parent group is no longer valid.`,
        });
        return;
      }
      subgroup = buildNewSubgroup(liveParent, { id: randomUUID(), name: nextName });
    }
    if (selectedSubgroupThreads.length === 0) {
      if (!request.onStartNewThreadInSubgroup) return;
      request.onStartNewThreadInSubgroup(subgroup);
      close();
      return;
    }
    setBusy(true);
    const targets = selectedSubgroupThreads;
    const attempt = pendingThreadsAtom(targets.map((thread) => ({ thread, conflict: true })));
    const release = appAtomRegistry.mount(attempt);
    const failed = await setGroups(targets.map((thread) => ({ thread, group: subgroup })));
    const duringSave = appAtomRegistry.get(attempt);
    release();
    if (failed.length === 0) {
      close();
      return;
    }
    if (failed.length < targets.length) setCreatedSubgroup(subgroup);
    setFailedThreads(
      failed.map((failure) => {
        const firstMove = duringSave[failure.index];
        if (!failure.conflict || !firstMove || firstMove.conflict) return failure;
        const { thread } = failure;
        const current = serverThread((atom) => appAtomRegistry.get(atom), thread);
        return current && sameThreadGroupIdentity(current.group, thread.group)
          ? { thread, conflict: false }
          : firstMove;
      }),
    );
    setSelectedThreadKeys(failed.map((failure) => threadKey(failure.thread)));
    setBusy(false);
  };

  const title =
    request.kind === "rename"
      ? gt`Edit group`
      : removing
        ? gt`Ungroup threads`
        : creatingSubgroup
          ? gt`New subgroup`
          : gt`Add to group`;
  const subgroupParentBreadcrumb = creatingSubgroup
    ? threadGroupBreadcrumb(request.parentGroup)
    : null;
  const dissolvingSubgroup = removing && (request.group.parents?.length ?? 0) > 0;

  const canSubmit =
    !busy &&
    (removing
      ? true
      : request.kind === "rename"
        ? groupName !== null && icon !== null
        : creatingSubgroup
          ? groupName !== null &&
            (selectedSubgroupThreads.length > 0 || request.onStartNewThreadInSubgroup !== undefined)
          : groupName !== null);

  const submitLabel = removing
    ? title
    : request.kind === "rename"
      ? gt`Save`
      : creatingSubgroup
        ? selectedSubgroupThreads.length > 0
          ? gt`${plural(
              { count: selectedSubgroupThreads.length },
              {
                one: part`Move ${{ count: selectedSubgroupThreads.length }} thread`,
                other: part`Move ${{ count: selectedSubgroupThreads.length }} threads`,
              },
            )}`
          : request.onStartNewThreadInSubgroup
            ? gt`Create & start thread`
            : gt`Create subgroup`
        : namedGroup
          ? gt`Add to group`
          : gt`Create group`;

  const submit = () => {
    if (!canSubmit) return;
    if (removing) {
      void applyChanges(
        buildThreadGroupDissolveChanges(currentShells(), request.group.id, {
          includeArchived: true,
        }),
      );
      return;
    }
    if (groupName === null) return;
    if (request.kind === "rename") {
      if (icon === null) return;
      const allShells = currentShells();
      if (renameParentChanged && resolvedRenameParent !== null) {
        const liveForest = canonicalThreadGroupForest(
          allShells.filter((thread) => thread.archivedAt === null),
        );
        if (
          !liveForest.has(resolvedRenameParent.id) ||
          !canReparentThreadGroup(liveForest, request.group.id, resolvedRenameParent.id)
        ) {
          toastManager.add({
            type: "error",
            title: gt`Could not move group`,
            description: gt`The selected parent group is no longer valid.`,
          });
          return;
        }
      }
      void applyChanges(
        buildThreadGroupEditChanges(
          allShells,
          request.group.id,
          {
            name: groupName,
            icon,
            ...(renameParentChanged ? { parentGroup: resolvedRenameParent } : {}),
          },
          { includeArchived: true },
        ),
      );
      return;
    }
    if (creatingSubgroup) {
      void applyCreateSubgroup(groupName);
      return;
    }
    void applyAdd(
      namedGroup ??
        (addParentGroup
          ? buildNewSubgroup(
              currentThreadGroup(
                addParentGroup,
                currentShells().filter((thread) => thread.archivedAt === null),
              ),
              { id: randomUUID(), name: groupName },
            )
          : { id: randomUUID(), name: groupName }),
    );
  };

  const showAddParentSelect =
    request.kind === "add" && groups.length > 0 && (groupName !== null || addParentGroup !== null);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className={request.kind === "rename" ? "sm:w-[34rem]" : "sm:max-w-md"}>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <span className="flex items-center gap-2">
                {creatingSubgroup ? (
                  <FolderPlusIcon className="size-4" />
                ) : (
                  <ListTreeIcon className="size-4" />
                )}
                {title}
              </span>
            </DialogTitle>
            {removing ? (
              <DialogDescription>
                {dissolvingSubgroup ? (
                  <T>Threads and subgroups move up to the parent group.</T>
                ) : (
                  <T>Threads stay in their current lists.</T>
                )}
              </DialogDescription>
            ) : request.kind === "rename" ? (
              <DialogDescription>
                <T>Change the group's name, icon, and color.</T>
              </DialogDescription>
            ) : subgroupParentBreadcrumb ? (
              <DialogDescription>
                {gt`Inside ${{ parent: subgroupParentBreadcrumb }}`}
              </DialogDescription>
            ) : null}
          </DialogHeader>
          <DialogPanel>
            {request.kind === "rename" ? (
              <Suspense fallback={<div className="h-[34rem]" />}>
                <GroupIconEditor
                  name={name}
                  onNameChange={setName}
                  fallbackName={request.group.name}
                  icon={icon}
                  onIconChange={setIcon}
                  count={memberCount}
                  parentGroup={resolvedRenameParent}
                  parentOptions={renameParentOptions}
                  onParentGroupChange={(nextParent) => {
                    setRenameParentChanged(true);
                    setRenameParentGroup(nextParent);
                  }}
                />
              </Suspense>
            ) : removing ? null : (
              <Input
                aria-label={creatingSubgroup ? gt`Subgroup name` : gt`Group name`}
                autoFocus
                disabled={busy || (creatingSubgroup && createdSubgroup !== null)}
                placeholder={creatingSubgroup ? gt`Subgroup name` : gt`Group name`}
                value={name}
                maxLength={80}
                onChange={(event) => setName(event.target.value)}
              />
            )}
            {showAddParentSelect ? (
              <div className="mt-3 space-y-1.5">
                <Label htmlFor="thread-group-add-parent">
                  <T>Parent group</T>
                </Label>
                <Select
                  value={addParentGroup?.id ?? NO_PARENT_VALUE}
                  disabled={busy}
                  onValueChange={(value) => {
                    setAddParentGroupId(!value || value === NO_PARENT_VALUE ? null : value);
                  }}
                >
                  <SelectTrigger id="thread-group-add-parent" aria-label={gt`Parent group`}>
                    {addParentGroup ? (
                      <ThreadGroupIcon icon={addParentGroup.icon} className="size-3.5 shrink-0" />
                    ) : null}
                    <SelectValue>
                      {addParentGroup
                        ? threadGroupBreadcrumb(addParentGroup)
                        : gt`None (top-level)`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    <SelectItem value={NO_PARENT_VALUE}>
                      <T>None (top-level)</T>
                    </SelectItem>
                    {groups.map(({ group: candidate }) => {
                      const breadcrumb = threadGroupBreadcrumb(candidate);
                      return (
                        <SelectItem key={candidate.id} value={candidate.id}>
                          <span className="inline-flex min-w-0 items-center gap-1.5">
                            <ThreadGroupIcon icon={candidate.icon} className="size-3.5 shrink-0" />
                            <span className="truncate" dir={textDirection(breadcrumb)}>
                              {breadcrumb}
                            </span>
                          </span>
                        </SelectItem>
                      );
                    })}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}
            {request.kind === "add" && groups.length > 0 ? (
              <div className="mt-3 flex flex-col">
                {groups
                  .filter(
                    (g) =>
                      pendingThreads.some((t) => t.group?.id !== g.group.id) && matchesSearch(g),
                  )
                  .map(({ group: g }) => {
                    const parentPath = g.parents?.length
                      ? g.parents.map((parent) => parent.name).join(" / ")
                      : null;
                    return (
                      <button
                        key={g.id}
                        type="button"
                        disabled={busy}
                        onClick={() => void applyAdd(g)}
                        className="flex h-9 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent"
                      >
                        <ThreadGroupIcon
                          icon={g.icon}
                          className="size-4 shrink-0 text-muted-foreground"
                        />
                        <span
                          className="min-w-0 flex-1 truncate"
                          dir={textDirection(parentPath ? `${parentPath} / ${g.name}` : g.name)}
                        >
                          {parentPath ? (
                            <span className="text-muted-foreground">{parentPath} / </span>
                          ) : null}
                          <span>{g.name}</span>
                        </span>
                      </button>
                    );
                  })}
              </div>
            ) : null}
            {creatingSubgroup && pendingThreads.length > 0 ? (
              <div className="mt-3 space-y-1.5">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>
                    {request.onStartNewThreadInSubgroup ? (
                      <T>Move threads into subgroup (optional)</T>
                    ) : (
                      <T>Select threads to move</T>
                    )}
                  </span>
                  {selectedSubgroupThreads.length > 0 ? (
                    <span className="tabular-nums">
                      {gt`${{ count: selectedSubgroupThreads.length }} selected`}
                    </span>
                  ) : null}
                </div>
                <div className="max-h-48 overflow-y-auto overscroll-contain rounded-lg border border-border/60 p-1">
                  {pendingThreads.map((thread) => {
                    const key = threadKey(thread);
                    const checked = selectedThreadKeys.includes(key);
                    return (
                      <label
                        key={key}
                        className="flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-sm hover:bg-accent"
                      >
                        <Checkbox
                          checked={checked}
                          disabled={busy}
                          onCheckedChange={(value) => toggleSubgroupThread(key, value === true)}
                        />
                        <span className="min-w-0 flex-1 truncate" dir={textDirection(thread.title)}>
                          {thread.title}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>
            ) : null}
            {creatingSubgroup &&
            selectedSubgroupThreads.length === 0 &&
            !request.onStartNewThreadInSubgroup ? (
              <p className="mt-2 text-xs text-muted-foreground">
                <T>Select at least one thread to move into this subgroup.</T>
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
