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
import { MessageSquareIcon } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { create } from "zustand";

import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentThreadGroupsEnabled, readThreadShells } from "../state/entities";
import { environmentThreadShells, threadEnvironment, threadFamilies } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { Button } from "./ui/button";
import { DialogWindow } from "./DialogWindow";
import { CommandDialog, CommandDialogPopup, CommandFooter } from "./ui/command";
import { saveIconShade } from "../iconColorStore";
import { textDirection } from "../textDirection";
import { toastManager } from "./ui/toast";
import { GroupTile, ThreadGroupPicker } from "./ThreadGroupPicker";

// The full Lucide set loads only when a group is edited.
const GroupIconEditor = lazy(() =>
  import("./settings/ProjectIconPickerDialog").then((module) => ({
    default: module.ProjectIconPickerDialog,
  })),
);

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
const EMPTY_MEMBERS = Atom.make<readonly Thread[]>([]);

const visibleThreadsAtom = Atom.make((get) =>
  filterVisibleThreadListThreads(get(environmentThreadShells.threadShellsAtom), {
    delegatedUnderParent: get(environmentThreadShells.delegatedUnderParentAtom),
  }),
);

const affectedMembers = Atom.family((id: string) =>
  Atom.make((get) =>
    get(environmentThreadShells.threadShellsAtom).filter((t) => t.group?.id === id),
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
  const members = useAtomValue(
    request.kind === "add" ? EMPTY_MEMBERS : affectedMembers(request.group.id),
  );
  const membersByGroup = useAtomValue(
    request.kind === "add" ? visibleGroupMembersAtom : EMPTY_GROUP_MEMBERS_ATOM,
  );
  const [name, setName] = useState("");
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

  const groupName = threadGroupName(name);
  // Only groups created by this dialog can be retried outside the list of offered groups.
  const namedGroup =
    groups.find((g) => g.lowercaseName === groupName?.toLowerCase())?.group ??
    retryGroups.find((g) => g.name === groupName);
  const matchesSearch = threadGroupSearch(groupName ?? "");

  const apply = async (target: ThreadGroup | null, hex?: string) => {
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
      if (request.kind !== "add") saveIconShade([request.group.id], target?.icon, hex);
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

  const group = request.group;
  const icon = group.icon ?? members.find((thread) => thread.group?.icon)?.group?.icon;
  const onOpenChange = (open: boolean) => {
    if (!open && !busy) close();
  };
  const count = members.length;
  const memberLabel = gt`${plural({ count }, { one: part`${{ count }} thread`, other: part`${{ count }} threads` })}`;
  if (request.kind === "rename")
    return (
      <Suspense fallback={null}>
        <GroupIconEditor
          group
          open
          current={icon}
          memberLabel={memberLabel}
          projectName={group.name}
          colorKey={group.id}
          busy={busy}
          onOpenChange={onOpenChange}
          onSelect={(nextName, nextIcon, hex) =>
            void apply(
              { id: group.id, name: nextName, ...(nextIcon ? { icon: nextIcon } : {}) },
              hex,
            )
          }
        />
      </Suspense>
    );

  return (
    <CommandDialog open onOpenChange={onOpenChange}>
      <CommandDialogPopup
        className="max-w-md overflow-hidden"
        aria-label={gt`Ungroup threads`}
        onBackdropPointerDown={() => onOpenChange(false)}
      >
        <div className="flex items-center justify-between gap-2 px-4 pt-3.5 text-xs">
          <span className="font-medium">
            <T>Ungroup threads</T>
          </span>
          <span className="text-muted-foreground">{memberLabel}</span>
        </div>
        <div className="flex items-center gap-3 px-4 py-3">
          <GroupTile group={icon ? { ...group, icon } : group} />
          <div className="min-w-0">
            <div className="truncate text-sm font-medium" dir="auto">
              {group.name}
            </div>
            <div className="text-xs text-muted-foreground">
              <T>Threads stay in their current lists.</T>
            </div>
          </div>
        </div>
        {count > 0 ? (
          <ul className="max-h-44 min-h-0 overflow-y-auto border-t border-border/60 px-4 py-2">
            {members.map((thread) => (
              <li
                key={thread.environmentId + ":" + thread.id}
                className="flex items-center gap-3 py-1.5 text-sm"
              >
                <span className="grid w-8 shrink-0 place-items-center text-muted-foreground">
                  <MessageSquareIcon className="size-3.5" />
                </span>
                <span dir={textDirection(thread.title)} className="truncate">
                  {thread.title}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        <CommandFooter>
          <div className="ms-auto flex items-center gap-2">
            <Button size="sm" variant="ghost" disabled={busy} onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button
              size="sm"
              disabled={busy}
              onClick={() => void apply(null)}
            >{gt`Ungroup`}</Button>
          </div>
        </CommandFooter>
      </CommandDialogPopup>
    </CommandDialog>
  );
}
