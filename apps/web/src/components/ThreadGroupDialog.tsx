import { randomUUID } from "../lib/utils";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { listedThreadGroups } from "@t3tools/client-runtime/state/thread-groups";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type ThreadGroup,
  type ThreadGroupRule,
} from "@t3tools/contracts";
import { lastPathSegment } from "@t3tools/shared/threadGroupRule";
import * as DateTime from "effect/DateTime";
import { T, Var, useGT, useMessages } from "gt-react";
import { ListTreeIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { create } from "zustand";

import {
  readEnvironmentThreadGroupsEnabled,
  readThreadShells,
  useThreadShells,
  useDelegatedUnderParent,
} from "../state/entities";
import { useUnfilteredArchivedThreadSnapshots } from "../lib/archivedThreadsState";
import { useConnectedEnvironmentIds, useEnvironmentIdentities } from "../state/environments";
import { orchestrationEnvironment } from "../state/orchestration";
import { readEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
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
import { Label } from "./ui/label";
import { Textarea } from "./ui/textarea";
import { Switch } from "./ui/switch";
import { toastManager } from "./ui/toast";
import { ThreadGroupIcon } from "./ProjectFavicon";

// The full Lucide set loads only when a group is edited.
const GroupIconEditor = lazy(() => import("./ThreadGroupIconEditor"));

type Thread = EnvironmentThreadShell;
type Request =
  | { kind: "add"; threads: readonly Thread[] }
  | { kind: "rename" | "dissolve" | "rule"; threads: readonly Thread[]; group: ThreadGroup };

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
      {request.kind === "rule" ? (
        <RuleDialogLoader request={request} close={close} />
      ) : (
        <ThreadGroupDialog request={request} archived={[]} close={close} />
      )}
    </DialogWindow>
  );
}

// The client keeps only active threads, and an archived member may hold the group's only rule.
function RuleDialogLoader({ request, close }: { request: Request; close: () => void }) {
  const gt = useGT();
  const environmentIds = useConnectedEnvironmentIds();
  const archive = useUnfilteredArchivedThreadSnapshots(environmentIds);
  // A background refresh keeps the last snapshot, so only the first load gates the editor.
  const loaded = archive.snapshots.length === environmentIds.length;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- without every archived copy a save could overwrite the group's only rule
  useEffect(() => {
    if (loaded || archive.error === null) return;
    toastManager.add({ type: "error", title: gt`Could not load archived threads` });
    close();
  }, [loaded, archive.error, gt, close]);
  if (!loaded) return null;
  const archived = archive.snapshots.flatMap(({ environmentId, snapshot }) =>
    snapshot.threads.map((thread) => ({
      environmentId,
      group: thread.group,
      updatedAt: DateTime.formatIso(thread.updatedAt),
    })),
  );
  return <ThreadGroupDialog request={request} archived={archived} close={close} />;
}

type GroupChange = {
  readonly thread: Thread;
  readonly group: ThreadGroup | null;
  readonly rule?: ThreadGroupRule | null;
};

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
  return listedThreadGroups(filterVisibleThreadListThreads(readThreadShells())).filter((group) =>
    threads.some((thread) => thread.group?.id !== group.id),
  );
}

/**
 * Moves threads into or out of groups, each on its own environment. A thread that changed group
 * since the caller read it keeps its newer group.
 */
export function useSetThreadGroups() {
  const gt = useGT();
  const m = useMessages();
  const setGroup = useOrchestrationCommand(threadEnvironment.setGroup, { reportFailure: false });
  return async (changes: readonly GroupChange[]) => {
    const results = await Promise.all(
      changes.map(({ thread, group, rule }) =>
        setGroup({
          environmentId: thread.environmentId,
          input: {
            threadId: thread.id,
            group,
            expectedGroup: thread.group ?? null,
            ...(rule === undefined ? {} : { rule }),
          },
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
  };
}

/** The machines whose member copy carries a branch or worktree rule, hidden members included. */
export function relatedThreadMachines(groupId: string) {
  return [
    ...new Set(
      readThreadShells()
        .filter(
          (thread) =>
            thread.group?.id === groupId &&
            (thread.group.rule?.branches?.length || thread.group.rule?.worktrees?.length),
        )
        .map((thread) => thread.environmentId),
    ),
  ];
}

/**
 * Files the ungrouped threads that match a group's branch or worktree rule, on each machine given.
 * Each server reads its own copy's rule. Toasts when none joined.
 */
export function useAddRelatedThreads() {
  const gt = useGT();
  const m = useMessages();
  const addRelated = useOrchestrationCommand(orchestrationEnvironment.addRelatedThreads, {
    reportFailure: false,
  });
  return async (groupId: string, environmentIds: readonly Thread["environmentId"][]) => {
    const results = await Promise.all(
      environmentIds.map((environmentId) => addRelated({ environmentId, input: { groupId } })),
    );
    const failed = results.find((result) => result._tag === "Failure");
    if (failed?._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Some threads could not be updated`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(failed), m) ??
          gt`Check the connection and try again.`,
      });
      return;
    }
    const filed = results.reduce(
      (total, result) => total + (result._tag === "Success" ? result.value.filed : 0),
      0,
    );
    if (filed === 0) toastManager.add({ type: "info", title: gt`No related threads found` });
  };
}

/** The rule a group shows: its own, or the worktree folder or branch that all its members share. */
function groupRuleDraft(rule: ThreadGroupRule | undefined, members: readonly Thread[]) {
  if (rule) return rule;
  const shared = (values: readonly (string | null)[]) =>
    values[0] && values.every((value) => value === values[0]) ? [values[0]] : undefined;
  const worktrees = shared(
    members.map((thread) => thread.worktreePath && lastPathSegment(thread.worktreePath)),
  );
  // Only a worktree is prefilled: a shared branch may be the default one, which would collect
  // every new thread on it, in every project.
  return worktrees ? { worktrees } : {};
}

// One pattern per line: a comma is a valid character in a branch or folder name.
const patterns = (text: string) => {
  const list = [...new Set(text.split("\n").map((pattern) => pattern.trim()))].filter(Boolean);
  return list.length > 0 ? list : undefined;
};
// The contract allows 16 patterns per list; more is marked invalid instead of cut.
const tooManyPatterns = (text: string) => (patterns(text)?.length ?? 0) > 16;

/**
 * The copy whose rule the server files by (the most recently active one that has a rule, archived
 * members included) and every machine with a member. A save writes only to the rule's machine,
 * or to every member's machine when no copy has a rule.
 */
type RuleCopy = Pick<Thread, "environmentId" | "group" | "updatedAt">;
export function groupRuleMachines(groupId: string | null, shells: readonly RuleCopy[]) {
  let ruleSource: RuleCopy | undefined;
  const environmentIds = new Set<Thread["environmentId"]>();
  for (const thread of shells) {
    if (thread.group?.id !== groupId) continue;
    environmentIds.add(thread.environmentId);
    if (
      thread.group?.rule &&
      (!ruleSource || Date.parse(thread.updatedAt) > Date.parse(ruleSource.updatedAt))
    )
      ruleSource = thread;
  }
  return { ruleSource, memberEnvironmentIds: [...environmentIds] };
}

function ThreadGroupDialog({
  request,
  archived,
  close,
}: {
  request: Request;
  archived: readonly RuleCopy[];
  close: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const shells = useThreadShells();
  const all = filterVisibleThreadListThreads(shells, {
    delegatedUnderParent: useDelegatedUnderParent(),
  });
  const groups = listedThreadGroups(all);
  const [name, setName] = useState(request.kind === "rename" ? request.group.name : "");
  // The heading may miss the icon when a filter hides the member that holds it.
  const [icon, setIcon] = useState<ThreadGroup["icon"] | null>(
    request.kind === "rename"
      ? (request.group.icon ??
          shells.find((thread) => thread.group?.id === request.group.id && thread.group.icon)?.group
            ?.icon)
      : undefined,
  );
  const ruleGroupId = request.kind === "rule" ? request.group.id : null;
  const { ruleSource, memberEnvironmentIds } = groupRuleMachines(ruleGroupId, [
    ...shells,
    ...archived,
  ]);
  // Read once with the draft: a newer copy that arrives later must not redirect the save.
  // Undefined when the group had no rule at open.
  const [ruleEnvironmentId] = useState(ruleSource?.environmentId);
  const [saveEnvironmentIds] = useState(
    ruleEnvironmentId ? [ruleEnvironmentId] : memberEnvironmentIds,
  );
  // Archived members count here, which the menu's check does not see.
  const ruleWritable = saveEnvironmentIds.every(
    (environmentId) =>
      readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) &&
      readEnvironmentScope(environmentId, AuthSettingsWriteScope),
  );
  const ruleLabel =
    useEnvironmentIdentities().find(
      (environment) => environment.environmentId === ruleEnvironmentId,
    )?.label ?? ruleEnvironmentId;
  const draftRule =
    request.kind === "rule" ? groupRuleDraft(ruleSource?.group?.rule, request.threads) : {};
  const [branches, setBranches] = useState(draftRule.branches?.join("\n") ?? "");
  const [worktrees, setWorktrees] = useState(draftRule.worktrees?.join("\n") ?? "");
  const [topic, setTopic] = useState(draftRule.topic === true);
  const [busy, setBusy] = useState(false);
  const setGroups = useSetThreadGroups();
  const setGroupRule = useOrchestrationCommand(orchestrationEnvironment.setGroupRule, {
    reportFailure: false,
  });
  const removing = request.kind === "dissolve";
  // Match only offered groups so typing a name cannot silently reopen a settled group.
  const namedGroup =
    request.kind === "add"
      ? groups.find((g) => g.name.toLowerCase() === name.trim().toLowerCase())
      : undefined;

  const apply = async (target: ThreadGroup | null) => {
    setBusy(true);
    // A rename or ungroup covers every member, including threads a filter or the archive hides.
    const targets =
      request.kind === "add"
        ? request.threads
        : shells.filter((thread) => thread.group?.id === request.group.id);
    await setGroups(targets.map((thread) => ({ thread, group: target })));
    close();
  };

  // Each machine's server sets the rule on its members there, also ones this client has not loaded.
  const applyRule = async (groupId: string, rule: ThreadGroupRule | null) => {
    setBusy(true);
    // Editing a rule changes only the machine it came from: another machine may keep its own.
    // A first rule goes to every machine with a member, archived ones included.
    const results = await Promise.all(
      saveEnvironmentIds.map((environmentId) =>
        setGroupRule({ environmentId, input: { groupId, rule } }),
      ),
    );
    const result = results.find((each) => each._tag === "Failure");
    if (result?._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Some threads could not be updated`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          gt`Check the connection and try again.`,
      });
      // Kept open with the draft, so the user can retry the machines that refused it.
      setBusy(false);
      return;
    }
    close();
  };

  const title =
    request.kind === "rename"
      ? gt`Edit group`
      : request.kind === "rule"
        ? gt`Collect new threads`
        : removing
          ? gt`Ungroup threads`
          : gt`Add to group`;
  const submit = () => {
    if (busy) return;
    if (removing) return void apply(null);
    if (request.kind === "rule") {
      if (!ruleWritable || tooManyPatterns(branches) || tooManyPatterns(worktrees)) return;
      const rule = {
        ...(patterns(branches) ? { branches: patterns(branches) } : {}),
        ...(patterns(worktrees) ? { worktrees: patterns(worktrees) } : {}),
        ...(topic ? { topic } : {}),
      };
      return void applyRule(request.group.id, Object.keys(rule).length > 0 ? rule : null);
    }
    if (!name.trim() || icon === null) return;
    void apply(
      request.kind === "rename"
        ? { id: request.group.id, name: name.trim(), ...(icon ? { icon } : {}) }
        : (namedGroup ?? { id: randomUUID(), name: name.trim() }),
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
            ) : request.kind === "rule" ? (
              <DialogDescription>
                <T>
                  New threads on this machine join the group when their branch or worktree matches.
                  Use * as a wildcard and put each pattern on its own line. By topic lets the title
                  model file a thread whose subject fits the group.
                </T>
              </DialogDescription>
            ) : null}
            {request.kind === "rule" && memberEnvironmentIds.length > 1 ? (
              <DialogDescription>
                {ruleEnvironmentId ? (
                  <T>
                    Saving changes the rule on <Var>{ruleLabel}</Var> only.
                  </T>
                ) : (
                  <T>The rule applies to every machine in the group.</T>
                )}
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
                  count={all.filter((thread) => thread.group?.id === request.group.id).length}
                />
              </Suspense>
            ) : request.kind === "rule" ? (
              <div className="flex flex-col gap-3">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="thread-group-rule-branches">
                    <T>Branches</T>
                  </Label>
                  <Textarea
                    id="thread-group-rule-branches"
                    autoFocus
                    rows={2}
                    placeholder="feature/login-*"
                    value={branches}
                    aria-invalid={tooManyPatterns(branches) || undefined}
                    onChange={(event) => setBranches(event.target.value)}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="thread-group-rule-worktrees">
                    <T>Worktrees</T>
                  </Label>
                  <Textarea
                    id="thread-group-rule-worktrees"
                    rows={2}
                    placeholder="login-*"
                    value={worktrees}
                    aria-invalid={tooManyPatterns(worktrees) || undefined}
                    onChange={(event) => setWorktrees(event.target.value)}
                  />
                </div>
                <div className="flex items-center gap-2">
                  <Label htmlFor="thread-group-rule-topic" className="flex-1">
                    <T>By topic</T>
                  </Label>
                  <Switch id="thread-group-rule-topic" checked={topic} onCheckedChange={setTopic} />
                </div>
              </div>
            ) : removing ? null : (
              <Input
                aria-label={gt`Group name`}
                dir="auto"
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
                      request.threads.some((t) => t.group?.id !== g.id) &&
                      g.name.toLowerCase().includes(name.trim().toLowerCase()),
                  )
                  .map((g) => (
                    <button
                      key={g.id}
                      type="button"
                      disabled={busy}
                      onClick={() => void apply(g)}
                      className="flex h-9 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent"
                    >
                      <ThreadGroupIcon
                        icon={g.icon}
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                      <span className="truncate" dir={textDirection(g.name)}>
                        {g.name}
                      </span>
                    </button>
                  ))}
              </div>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button
              type="submit"
              disabled={
                busy ||
                (request.kind === "rule"
                  ? !ruleWritable || tooManyPatterns(branches) || tooManyPatterns(worktrees)
                  : !removing && (!name.trim() || icon === null))
              }
            >
              {removing
                ? title
                : request.kind === "rename" || request.kind === "rule"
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
