import { useAtomValue } from "@effect/atom-react";
import { randomUUID } from "../lib/utils";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  resolveThreadGroupProject,
  searchableThreadGroups,
  threadGroupActiveProjectKeys,
  threadGroupActiveProjects,
  threadGroupIcons,
  threadGroupName,
  threadGroupSearch,
} from "@t3tools/client-runtime/state/thread-groups";
import { threadGroupSupportsProjectIcons } from "@t3tools/client-runtime/thread-group-editor";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import {
  sameThreadGroup,
  threadGroupIconOf,
  withThreadGroupIcon,
  type ThreadGroup,
  type ThreadGroupIcon as ThreadGroupIconSpec,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import { ListTreeIcon } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { create } from "zustand";

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  readEnvironmentThreadGroupProjectIconsSupported,
  readEnvironmentThreadGroupsEnabled,
  readThreadShells,
} from "../state/entities";
import { environmentServerConfigsAtom } from "../state/server";
import { environmentThreadShells, threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { textDirection } from "../textDirection";
import { Button } from "./ui/button";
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
import { toastManager } from "./ui/toast";
import { useEnvironmentLookups, useProjectLookups } from "./CommandPaletteLookups";
import { ThreadGroupIcon } from "./ProjectFavicon";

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
 * since the caller read it keeps its newer group. Returns the changes that failed.
 */
export function useSetThreadGroups() {
  const gt = useGT();
  const m = useMessages();
  const setGroup = useOrchestrationCommand(threadEnvironment.setGroup, { reportFailure: false });
  return async (changes: readonly GroupChange[]): Promise<readonly GroupChange[]> => {
    const results = await Promise.all(
      changes.map(({ thread, group }) =>
        setGroup({
          environmentId: thread.environmentId,
          input: { threadId: thread.id, group, expectedGroup: thread.group ?? null },
        }),
      ),
    );
    const failed = results.find((result) => result._tag === "Failure");
    if (failed) {
      toastManager.add({
        type: "error",
        title: gt`Some threads could not be updated`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(failed), m) ??
          gt`Check the connection and try again.`,
      });
    }
    return changes.filter((_, index) => results[index]?._tag === "Failure");
  };
}

const searchableGroupsAtom = Atom.make((get) =>
  searchableThreadGroups(get(environmentThreadShells.listedThreadGroupsAtom)),
);
const EMPTY_SEARCHABLE_GROUPS_ATOM = Atom.make<Atom.Type<typeof searchableGroupsAtom>>([]);
const ZERO_MEMBER_COUNT_ATOM = Atom.make(0);
const EMPTY_THREADS_ATOM = Atom.make<ReadonlyArray<Thread>>([]);
const EMPTY_SERVER_CONFIGS_ATOM = Atom.make<Atom.Type<typeof environmentServerConfigsAtom>>(
  new Map(),
);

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
  const allThreads = useAtomValue(
    request.kind === "dissolve" ? EMPTY_THREADS_ATOM : environmentThreadShells.threadShellsAtom,
  );
  const serverConfigs = useAtomValue(
    request.kind === "rename" ? environmentServerConfigsAtom : EMPTY_SERVER_CONFIGS_ATOM,
  );
  const { projectByKey, projectIconFallbacksByKey } = useProjectLookups();
  const { environmentLabelById } = useEnvironmentLookups();
  const [name, setName] = useState(request.kind === "rename" ? request.group.name : "");
  // The heading may miss the icon when a filter hides the member that holds it.
  const [icon, setIcon] = useState<ThreadGroupIconSpec | null | undefined>(() =>
    request.kind === "rename"
      ? (() => {
          const aggregate = threadGroupIcons(readThreadShells()).get(request.group.id);
          return aggregate?.kind === "project"
            ? aggregate
            : (threadGroupIconOf(request.group) ?? aggregate);
        })()
      : undefined,
  );
  const canUseProjectIcons =
    request.kind === "rename" &&
    threadGroupSupportsProjectIcons(
      request.group.id,
      allThreads,
      (environmentId) =>
        serverConfigs.get(environmentId)?.environment.capabilities.threadGroupProjectIcons === true,
    );
  const activeProjects =
    request.kind === "rename" && canUseProjectIcons
      ? threadGroupActiveProjects({
          groupId: request.group.id,
          threads: allThreads,
          projects: projectByKey,
          environmentLabel: (environmentId) => environmentLabelById.get(environmentId) ?? null,
        })
      : [];
  const activeProjectKeysByGroup =
    request.kind === "add" ? threadGroupActiveProjectKeys(allThreads) : null;
  const [busy, setBusy] = useState(false);
  // A new group is in the list before the reply, but the dialog that makes it must not offer it.
  const [groups, setOfferedGroups] = useState(listedGroups);
  if (!busy && groups !== listedGroups) setOfferedGroups(listedGroups);
  // After a partial failure, retry only the threads that did not move: the moved ones no longer
  // match their snapshot group, so resending them would fail the server's membership check.
  const [pendingThreads, setPendingThreads] = useState(
    request.kind === "add" ? request.threads : [],
  );
  const setGroups = useSetThreadGroups();
  const removing = request.kind === "dissolve";
  const groupName = threadGroupName(name);
  // Match only offered groups so typing a name cannot silently reopen a settled group.
  const namedGroup =
    request.kind === "add"
      ? groups.find((g) => g.lowercaseName === groupName?.toLowerCase())?.group
      : undefined;
  const matchesSearch = threadGroupSearch(groupName ?? "");

  const apply = async (target: ThreadGroup | null) => {
    setBusy(true);
    // A rename or ungroup covers every member, including threads a filter or the archive hides.
    const targets =
      request.kind === "add"
        ? pendingThreads.filter((thread) => thread.group?.id !== target?.id)
        : readThreadShells().filter((thread) => thread.group?.id === request.group.id);
    const changes = targets.flatMap((thread) => {
      if (
        request.kind === "rename" &&
        target?.iconProject !== undefined &&
        !readEnvironmentThreadGroupProjectIconsSupported(thread.environmentId)
      ) {
        // Older servers strip `iconProject` and would clear any manual icon; keep their icon.
        const live = thread.group!;
        const group = { ...live, name: target.name };
        return sameThreadGroup(live, group) ? [] : [{ thread, group }];
      }
      return [{ thread, group: target }];
    });
    const failed = await setGroups(changes);
    if (failed.length === 0) {
      close();
      return;
    }
    setPendingThreads(failed.map((change) => change.thread));
    setBusy(false);
  };

  const title =
    request.kind === "rename" ? gt`Edit group` : removing ? gt`Ungroup threads` : gt`Add to group`;
  const submit = () => {
    if (busy) return;
    if (removing) return void apply(null);
    if (groupName === null || icon === null) return;
    void apply(
      request.kind === "rename"
        ? withThreadGroupIcon({ id: request.group.id, name: groupName }, icon)
        : (namedGroup ?? { id: randomUUID(), name: groupName }),
    );
  };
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
                <ListTreeIcon className="size-4" />
                {title}
              </span>
            </DialogTitle>
            {removing ? (
              <DialogDescription>
                <T>Threads stay in their current lists.</T>
              </DialogDescription>
            ) : request.kind === "rename" ? (
              <DialogDescription>
                <T>Change the group's name, icon, and color.</T>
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
                  activeProjects={activeProjects}
                  projectIconFallbacksByKey={projectIconFallbacksByKey}
                  count={memberCount}
                />
              </Suspense>
            ) : removing ? null : (
              <Input
                aria-label={gt`Group name`}
                autoFocus
                placeholder={gt`Group name`}
                value={name}
                maxLength={80}
                onChange={(event) => setName(event.target.value)}
              />
            )}
            {request.kind === "add" && groups.length > 0 ? (
              <div className="mt-3 flex flex-col">
                {groups
                  .filter(
                    (g) =>
                      request.threads.some((t) => t.group?.id !== g.group.id) && matchesSearch(g),
                  )
                  .map(({ group: g }) => {
                    const gIcon = threadGroupIconOf(g);
                    const gProject = resolveThreadGroupProject({
                      icon: gIcon,
                      activeProjectKeys: activeProjectKeysByGroup?.get(g.id),
                      projects: projectByKey,
                    });
                    const gFallbacks = gProject
                      ? projectIconFallbacksByKey.get(`${gProject.environmentId}:${gProject.id}`)
                      : undefined;
                    return (
                      <button
                        key={g.id}
                        type="button"
                        disabled={busy}
                        onClick={() => void apply(g)}
                        className="flex h-9 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent"
                      >
                        <ThreadGroupIcon
                          icon={gIcon}
                          project={gProject}
                          fallbackProjects={gFallbacks}
                          className="size-4 shrink-0 text-muted-foreground"
                        />
                        <span className="truncate" dir={textDirection(g.name)}>
                          {g.name}
                        </span>
                      </button>
                    );
                  })}
              </div>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button
              type="submit"
              disabled={busy || (!removing && (groupName === null || icon === null))}
            >
              {removing
                ? title
                : request.kind === "rename"
                  ? gt`Save`
                  : namedGroup
                    ? gt`Add to group`
                    : gt`Create group`}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
