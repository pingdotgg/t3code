import { useAtomValue } from "@effect/atom-react";
import { randomUUID } from "../lib/utils";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  searchableThreadGroups,
  threadGroupName,
  threadGroupSearch,
  threadGroups,
} from "@t3tools/client-runtime/state/thread-groups";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { LayersIcon } from "lucide-react";
import { lazy, Suspense, useState, type FormEvent } from "react";
import { create } from "zustand";

import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentThreadGroupsEnabled, readThreadShells } from "../state/entities";
import { environmentThreadShells, threadEnvironment, threadFamilies } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { Button } from "./ui/button";
import { DialogWindow } from "./DialogWindow";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "./ui/dialog";
import {
  CommandDialog,
  CommandDialogPopup,
  CommandFooter,
  CommandFooterAction,
} from "./ui/command";
import { Input } from "./ui/input";
import { ProjectIconGlyph } from "./ProjectFavicon";
import { toastManager } from "./ui/toast";
import { ThreadGroupPicker } from "./ThreadGroupPicker";

// The full Lucide set loads only when a group is edited.
const GroupIconEditor = lazy(() => import("./ThreadGroupIconEditor"));

type Thread = EnvironmentThreadShell;
type Request =
  | { kind: "add"; threads: readonly Thread[] }
  | { kind: "rename" | "dissolve"; threads: readonly Thread[]; group: ThreadGroup };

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
          input: { threadId: thread.id, group, expectedGroup: thread.group ?? null },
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

const visibleThreadsAtom = Atom.make((get) =>
  filterVisibleThreadListThreads(get(environmentThreadShells.threadShellsAtom), {
    delegatedUnderParent: get(environmentThreadShells.delegatedUnderParentAtom),
  }),
);

const visibleGroupMemberCountAtom = Atom.family((groupId: string) =>
  Atom.make(
    (get) => get(visibleThreadsAtom).filter((thread) => thread.group?.id === groupId).length,
  ),
);

const visibleGroupMembersAtom = Atom.make((get) => threadGroups(get(visibleThreadsAtom)));
const EMPTY_GROUP_MEMBERS_ATOM = Atom.make<Atom.Type<typeof visibleGroupMembersAtom>>(new Map());

// The server's row. The shown one already has the group a save in flight asks for.
function serverThread(get: <A>(atom: Atom.Atom<A>) => A, { environmentId, id }: Thread) {
  return get(threadFamilies.snapshotAtom(environmentId))?.threads.find((t) => t.id === id);
}

// A partially created group may be settled or still in flight. Respect a subsequent rename.
const createdGroupsAtom = Atom.family((created: readonly ThreadGroup[]) =>
  Atom.make((get) => {
    const previous = Option.getOrElse(get.self<readonly ThreadGroup[]>(), () => created);
    const environmentIds = [...enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))];
    return previous.map((group) => {
      const members = environmentIds.flatMap((id) =>
        (get(threadFamilies.snapshotAtom(id))?.threads ?? []).filter(
          (thread) => thread.archivedAt === null && thread.group?.id === group.id,
        ),
      );
      return (members.find((thread) => thread.group?.icon) ?? members[0])?.group ?? group;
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
      if (
        !current ||
        (current.group?.id === thread.group?.id && current.group?.name === thread.group?.name)
      ) {
        return entry;
      }
      return { thread: { ...thread, group: current.group }, conflict: false };
    });
  }),
);

function ThreadGroupDialog({ request, close }: { request: Request; close: () => void }) {
  const gt = useGT();
  const listedGroups = useAtomValue(
    request.kind === "add" ? searchableGroupsAtom : EMPTY_SEARCHABLE_GROUPS_ATOM,
  );
  const memberCount = useAtomValue(
    request.kind === "rename"
      ? visibleGroupMemberCountAtom(request.group.id)
      : ZERO_MEMBER_COUNT_ATOM,
  );
  const membersByGroup = useAtomValue(
    request.kind === "add" ? visibleGroupMembersAtom : EMPTY_GROUP_MEMBERS_ATOM,
  );
  const [name, setName] = useState(request.kind === "rename" ? request.group.name : "");
  // The heading may miss the icon when a filter hides the member that holds it.
  const [icon, setIcon] = useState<ThreadGroup["icon"] | null>(() =>
    request.kind === "rename"
      ? (request.group.icon ??
        readThreadShells().find(
          (thread) => thread.group?.id === request.group.id && thread.group.icon,
        )?.group?.icon)
      : undefined,
  );
  const [busy, setBusy] = useState(false);
  // A new group is in the list before the reply, but the dialog that makes it must not offer it.
  const [groups, setOfferedGroups] = useState(listedGroups);
  if (!busy && groups !== listedGroups) setOfferedGroups(listedGroups);
  const [failedThreads, setFailedThreads] = useState<readonly PendingThread[]>([]);
  const pending = useAtomValue(pendingThreadsAtom(failedThreads));
  const pendingThreads =
    pending.length > 0 ? pending.map((entry) => entry.thread) : request.threads;
  const [created, setCreated] = useState<readonly ThreadGroup[]>([]);
  const retryGroups = useAtomValue(createdGroupsAtom(created));
  const setGroups = useSetThreadGroups();
  const removing = request.kind === "dissolve";
  const groupName = threadGroupName(name);
  // Only groups created by this dialog can be retried outside the list of offered groups.
  const namedGroup =
    groups.find((g) => g.lowercaseName === groupName?.toLowerCase())?.group ??
    retryGroups.find((g) => g.name === groupName);
  const matchesSearch = threadGroupSearch(groupName ?? "");

  const apply = async (target: ThreadGroup | null) => {
    setBusy(true);
    // A rename or ungroup covers every member, including threads a filter or the archive hides.
    const targets =
      request.kind === "add"
        ? pendingThreads
        : readThreadShells().filter((thread) => thread.group?.id === request.group.id);
    // A thread may move away and back while another server is still saving.
    const attempt = pendingThreadsAtom(
      request.kind === "add" ? targets.map((thread) => ({ thread, conflict: true })) : [],
    );
    // A new group can be renamed and hidden before the last server replies.
    const creating =
      request.kind === "add" &&
      targets.length > 1 &&
      target &&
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
    if (request.kind === "add") {
      if (observed && failed.length < targets.length) setCreated(observed);
      setFailedThreads(
        failed.map((failure) => {
          const firstMove = duringSave[failure.index];
          if (!failure.conflict || !firstMove || firstMove.conflict) return failure;
          const { thread } = failure;
          const current = serverThread((atom) => appAtomRegistry.get(atom), thread);
          // Only a return to the submitted membership supersedes the first move.
          return current &&
            current.group?.id === thread.group?.id &&
            current.group?.name === thread.group?.name
            ? { thread, conflict: false }
            : firstMove;
        }),
      );
    }
    setBusy(false);
  };

  if (request.kind === "add") {
    return (
      <ThreadGroupPicker
        threads={pendingThreads}
        groups={groups
          .filter((g) => pendingThreads.some((t) => t.group?.id !== g.group.id) && matchesSearch(g))
          .map((g) => g.group)}
        membersByGroup={membersByGroup}
        name={name}
        onNameChange={setName}
        newName={groups.some((g) => g.group === namedGroup) ? null : groupName}
        busy={busy}
        onJoin={(group) => void apply(group)}
        onCreate={() => {
          if (groupName !== null) void apply(namedGroup ?? { id: randomUUID(), name: groupName });
        }}
        onClose={close}
      />
    );
  }

  const submit = () => {
    if (busy) return;
    if (removing) return void apply(null);
    if (groupName === null || icon === null) return;
    void apply({ id: request.group.id, name: groupName, ...(icon ? { icon } : {}) });
  };
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    submit();
  };
  const onOpenChange = (open: boolean) => {
    if (!open && !busy) close();
  };

  if (removing) {
    return (
      <Dialog open onOpenChange={onOpenChange}>
        <DialogPopup size="sm" showCloseButton={false}>
          <form onSubmit={onSubmit}>
            <DialogHeader>
              <DialogTitle>
                <T>Ungroup threads</T>
              </DialogTitle>
              <DialogDescription>
                <T>Threads stay in their current lists.</T>
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={close}>
                <T>Cancel</T>
              </Button>
              <Button type="submit" disabled={busy}>
                {gt`Ungroup threads`}
              </Button>
            </DialogFooter>
          </form>
        </DialogPopup>
      </Dialog>
    );
  }

  return (
    <CommandDialog open onOpenChange={onOpenChange}>
      <CommandDialogPopup
        aria-label={gt`Edit group`}
        className="max-w-md overflow-hidden"
        onBackdropPointerDown={() => onOpenChange(false)}
      >
        <form className="flex min-h-0 flex-col" onSubmit={onSubmit}>
          <div className="flex shrink-0 items-center gap-2 px-4 pt-3.5 pb-1 text-xs">
            <span className="font-medium">
              <T>Edit group</T>
            </span>
            {memberCount > 0 ? (
              <span className="ms-auto text-muted-foreground">
                {gt`${plural({ count: memberCount }, { one: part`${{ count: memberCount }} thread`, other: part`${{ count: memberCount }} threads` })}`}
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center border-b border-foreground/5 ps-4 pe-1.5 py-1.5">
            {icon ? (
              <ProjectIconGlyph icon={icon} className="size-4" />
            ) : (
              <LayersIcon className="size-4 shrink-0 text-secondary-label" />
            )}
            <Input
              unstyled
              size="lg"
              autoFocus
              aria-label={gt`Name`}
              placeholder={request.group.name}
              value={name}
              maxLength={80}
              autoComplete="off"
              aria-invalid={groupName === null}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </div>
          <div className="min-h-0 overflow-y-auto px-4 pt-3">
            <Suspense fallback={<div className="h-68" />}>
              <GroupIconEditor
                fallbackName={request.group.name}
                icon={icon}
                onIconChange={setIcon}
              />
            </Suspense>
          </div>
          <CommandFooter>
            {icon !== undefined ? (
              <CommandFooterAction
                type="button"
                className="-ms-2"
                onClick={() => setIcon(undefined)}
              >
                <T>Remove icon</T>
              </CommandFooterAction>
            ) : null}
            <div className="ms-auto flex items-center gap-2">
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={close}>
                <T>Cancel</T>
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={busy || groupName === null || icon === null}
              >
                {gt`Save`}
              </Button>
            </div>
          </CommandFooter>
        </form>
      </CommandDialogPopup>
    </CommandDialog>
  );
}
