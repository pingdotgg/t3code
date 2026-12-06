import { cn, randomUUID } from "../lib/utils";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { threadGroups } from "@t3tools/client-runtime/state/thread-groups";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ModelSelection,
  type ThreadGroup,
  type ThreadGroupSuggestions,
} from "@t3tools/contracts";
import { pickModelSelection } from "@t3tools/shared/model";
import { T, useGT, useMessages } from "gt-react";
import { ListTreeIcon, BotIcon } from "lucide-react";
import { useId, useState } from "react";
import { create } from "zustand";

import { useEnvironmentSettings } from "../hooks/useSettings";
import {
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionState,
} from "../modelSelection";
import { readThreadShells, useThreadShells, useDelegatedUnderParent } from "../state/entities";
import {
  useEnvironmentIdentities,
  useEnvironmentProviders,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { useEnvironmentsWithScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useTextGenerationTargets } from "../textGenerators";
import { ProviderModelPicker } from "./chat/ProviderModelPicker";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "./settings/settingsLayout";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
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
import { Select, SelectTrigger, SelectPopup, SelectValue, SelectItem } from "./ui/select";
import { toastManager } from "./ui/toast";

type Thread = EnvironmentThreadShell;
type Request =
  | { kind: "organize" | "add"; threads: readonly Thread[] }
  | { kind: "rename" | "dissolve"; threads: readonly Thread[]; group: ThreadGroup };

const useRequest = create<{ request: Request | null }>(() => ({ request: null }));
export function openThreadGroupDialog(request: Request) {
  useRequest.setState({ request });
}

function close() {
  useRequest.setState({ request: null });
}

export function ThreadGroupDialogHost() {
  const request = useRequest((s) => s.request);
  return request ? <ThreadGroupDialog request={request} /> : null;
}

type Proposal = { group: ThreadGroup; members: Thread[]; existing: boolean };

function reviewSuggestions(
  result: ThreadGroupSuggestions,
  candidates: readonly Thread[],
  groups: readonly ThreadGroup[],
): Proposal[] {
  const used = new Set<number>();
  const proposals: Proposal[] = [];
  for (const suggestion of result.suggestions) {
    const { existingGroup, threads } = suggestion;
    const existing = existingGroup === null ? null : groups[existingGroup];
    if (existing === undefined) continue;
    const name = suggestion.name.trim();
    if (!name || name.length > 80 || /\p{Cc}/u.test(name)) continue;
    const indices = [...new Set(threads)].filter((i) => candidates[i] && !used.has(i));
    if (indices.length < (existing ? 1 : 2)) continue;
    for (const i of indices) used.add(i);
    proposals.push({
      group: existing ?? { id: randomUUID(), name },
      members: indices.map((i) => candidates[i]!),
      existing: existing !== null,
    });
  }
  return proposals;
}

function key(thread: Thread) {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

type GroupChange = { readonly thread: Thread; readonly group: ThreadGroup | null };

/** The changes that take each grouped thread out of its group. */
export function ungrouped(threads: readonly Thread[]): GroupChange[] {
  return threads.flatMap((thread) => (thread.group ? [{ thread, group: null }] : []));
}

/** The groups a menu offers for `threads`, by name: each group that does not hold all of them. */
export function joinableGroups(threads: readonly Thread[]): ThreadGroup[] {
  return [...threadGroups(filterVisibleThreadListThreads(readThreadShells())).values()]
    .map((members) => members[0]!.group!)
    .filter((group) => threads.some((thread) => thread.group?.id !== group.id))
    .toSorted((a, b) => a.name.localeCompare(b.name));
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
  };
}

/** The model for one Organize run. It starts at the machine's text generation model and is not saved. */
function OrganizeModelPicker(props: {
  readonly environmentId: EnvironmentId;
  readonly value: ModelSelection | null;
  readonly disabled: boolean;
  readonly onChange: (selection: ModelSelection) => void;
}) {
  const settings = useEnvironmentSettings(props.environmentId);
  const providers = useEnvironmentProviders().get(props.environmentId);
  const targets = useTextGenerationTargets({
    environmentId: props.environmentId,
    settings,
    providers: (providers ?? []).filter((provider) => provider.supportsTextGeneration !== false),
    projectId: null,
    selections: [props.value, settings.textGenerationModelSelection],
  });
  if (!targets.entries.some((entry) => entry.enabled && entry.isAvailable)) return null;
  const selection = resolveAppModelSelectionState(
    props.value ? { ...settings, textGenerationModelSelection: props.value } : settings,
    targets.providers,
    targets.entries,
  );
  return (
    <ProviderModelPicker
      environmentId={props.environmentId}
      activeInstanceId={selection.instanceId}
      model={selection.model}
      lockedProvider={null}
      instanceEntries={targets.entries}
      modelOptionsByInstance={getTextGenerationModelOptionsByInstance(
        settings,
        targets.providers,
        selection.instanceId,
        selection.model,
      )}
      disabled={props.disabled}
      triggerClassName={cn(SETTINGS_PICKER_TRIGGER_CLASSNAME, "w-full text-left")}
      onInstanceModelChange={(instanceId, model) =>
        props.onChange(pickModelSelection(selection, instanceId, model))
      }
    />
  );
}

function ThreadGroupDialog({ request }: { request: Request }) {
  const gt = useGT();
  const m = useMessages();
  const hostSelectId = useId();
  const environments = useEnvironmentIdentities();
  const primary = usePrimaryEnvironmentId();
  const permitted = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const hosts = environments.filter((env) => permitted.has(env.environmentId));
  const [hostId, setHostId] = useState(primary);
  // Null runs the machine's own text generation model.
  const [model, setModel] = useState<ModelSelection | null>(null);
  const host = hosts.find((env) => env.environmentId === hostId) ?? hosts[0];
  const shells = useThreadShells();
  const all = filterVisibleThreadListThreads(shells, {
    delegatedUnderParent: useDelegatedUnderParent(),
  });
  const groups = [...threadGroups(all).values()].map((members) => members[0]!.group!);
  const [name, setName] = useState(request.kind === "rename" ? request.group.name : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [proposals, setProposals] = useState<Proposal[] | null>(null);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  const suggest = useOrchestrationCommand(threadEnvironment.suggestGroups, {
    reportFailure: false,
  });
  const setGroups = useSetThreadGroups();
  const organizing = request.kind === "organize";
  const removing = request.kind === "dissolve";
  // Typing an existing name joins that group. Two groups with one name are hard to tell apart.
  const namedGroup =
    request.kind === "add"
      ? groups.find((g) => g.name.toLowerCase() === name.trim().toLowerCase())
      : undefined;
  const candidates = request.threads
    .filter((t) => !t.group && permitted.has(t.environmentId))
    .slice(0, 100);
  const selected = proposals?.flatMap(({ group, members, existing }) => {
    // An existing group can be renamed or removed while the suggestions are on screen.
    const current = existing ? groups.find((g) => g.id === group.id) : group;
    if (!current) return [];
    const included = members.filter((t) => !excluded.has(key(t)));
    return included.length < (existing ? 1 : 2)
      ? []
      : included.map((thread) => ({ thread, group: current }));
  });

  const generate = async () => {
    if (!host) return;
    setBusy(true);
    setError(null);
    const existing = groups.slice(0, 100);
    const result = await suggest({
      environmentId: host.environmentId,
      input: {
        titles: candidates.map((t) => t.title.slice(0, 256)),
        groups: existing.map((g) => g.name),
        ...(model ? { modelSelection: model } : {}),
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Could not suggest groups.`,
      );
      return;
    }
    setProposals(reviewSuggestions(result.value, candidates, existing));
  };

  const apply = async (target: ThreadGroup | null) => {
    setBusy(true);
    // A rename or ungroup covers every member, including threads a filter or the archive hides.
    const targets =
      request.kind === "rename" || request.kind === "dissolve"
        ? shells.filter((thread) => thread.group?.id === request.group.id)
        : request.threads;
    await setGroups(selected ?? targets.map((thread) => ({ thread, group: target })));
    close();
  };

  const title =
    request.kind === "rename"
      ? gt`Rename group`
      : request.kind === "dissolve"
        ? gt`Ungroup threads`
        : organizing
          ? gt`Organize threads`
          : gt`Add to group`;
  const noMatches = proposals?.length === 0;
  // The model call can take a while and applies nothing, so it stays cancelable.
  const generating = busy && organizing && !proposals;
  const submit = () => {
    if (busy) return;
    if (organizing && !proposals) return void generate();
    if (noMatches) return close();
    if (organizing || removing) return void apply(null);
    if (!name.trim()) return;
    void apply(
      request.kind === "rename"
        ? { id: request.group.id, name: name.trim() }
        : (namedGroup ?? { id: randomUUID(), name: name.trim() }),
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && (!busy || generating)) close();
      }}
    >
      <DialogPopup className="sm:max-w-md">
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
                {organizing ? (
                  <BotIcon className="size-4 text-thread-group" />
                ) : (
                  <ListTreeIcon className="size-4" />
                )}
                {title}
              </span>
            </DialogTitle>
            {organizing ? (
              <DialogDescription>
                {noMatches
                  ? gt`No close matches found.`
                  : proposals
                    ? gt`Choose which threads to group. New groups need at least two threads.`
                    : !candidates.length
                      ? gt`No ungrouped threads to organize.`
                      : hosts.length === 1 && host
                        ? gt`A model on ${{ machine: host.label }} suggests groups for up to 100 ungrouped threads. Only titles and existing group names are sent, not messages. Nothing changes until you review and apply.`
                        : gt`A model suggests groups for up to 100 ungrouped threads. Only titles and existing group names are sent, not messages. Nothing changes until you review and apply.`}
              </DialogDescription>
            ) : null}
            {removing ? (
              <DialogDescription>
                <T>Threads stay in their current lists.</T>
              </DialogDescription>
            ) : null}
          </DialogHeader>
          <DialogPanel>
            {!organizing && !removing ? (
              <Input
                aria-label={gt`Group name`}
                autoFocus
                placeholder={gt`Group name`}
                value={name}
                maxLength={80}
                onChange={(event) => setName(event.target.value)}
              />
            ) : null}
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
                      <ListTreeIcon className="size-4 shrink-0 text-muted-foreground" />
                      <span className="truncate">{g.name}</span>
                    </button>
                  ))}
              </div>
            ) : null}
            {organizing && !proposals && host && candidates.length > 0 ? (
              <div className="grid grid-cols-[minmax(max-content,1fr)_minmax(0,13.5rem)] items-center gap-x-4 gap-y-2.5 text-sm">
                {hosts.length > 1 ? (
                  <>
                    <label
                      htmlFor={hostSelectId}
                      className="whitespace-nowrap text-muted-foreground"
                    >
                      {gt`Run on`}
                    </label>
                    <Select
                      items={hosts.map((h) => ({ value: h.environmentId, label: h.label }))}
                      value={host.environmentId}
                      onValueChange={(id) => {
                        setHostId(id);
                        setModel(null);
                      }}
                      disabled={busy}
                    >
                      <SelectTrigger id={hostSelectId} size="sm" aria-label={gt`Run on`}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectPopup>
                        {hosts.map((h) => (
                          <SelectItem key={h.environmentId} value={h.environmentId}>
                            {h.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </>
                ) : null}
                <span className="whitespace-nowrap text-muted-foreground">
                  {gt`Model (this run)`}
                </span>
                <OrganizeModelPicker
                  environmentId={host.environmentId}
                  value={model}
                  disabled={busy}
                  onChange={setModel}
                />
              </div>
            ) : null}
            {proposals?.map(({ group, members }) => (
              <div key={key(members[0]!)} className="mb-3 last:mb-0">
                <div className="flex items-center gap-2 py-1.5 text-sm font-medium">
                  <ListTreeIcon className="size-4 shrink-0 text-thread-group" />
                  {group.name}
                </div>
                {members.map((thread) => (
                  <label
                    key={key(thread)}
                    className="flex cursor-pointer items-center gap-2 rounded-md px-1 py-2 text-sm hover:bg-accent"
                  >
                    <Checkbox
                      checked={!excluded.has(key(thread))}
                      disabled={busy}
                      onCheckedChange={(checked) => {
                        const next = new Set(excluded);
                        if (checked) next.delete(key(thread));
                        else next.add(key(thread));
                        setExcluded(next);
                      }}
                    />
                    <span className="min-w-0 flex-1 truncate">{thread.title}</span>
                    {members.some((other) => other.environmentId !== thread.environmentId) ? (
                      <span className="max-w-1/3 truncate text-xs text-secondary-label">
                        {environments.find((e) => e.environmentId === thread.environmentId)?.label}
                      </span>
                    ) : null}
                  </label>
                ))}
              </div>
            ))}
            {error ? (
              <p role="alert" className="mt-2 text-sm text-destructive-foreground">
                {error}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            {!noMatches ? (
              <Button
                type="button"
                variant="outline"
                disabled={busy && !generating}
                onClick={close}
              >
                <T>Cancel</T>
              </Button>
            ) : null}
            <Button
              type="submit"
              disabled={
                busy ||
                (organizing
                  ? !noMatches && (selected ? !selected.length : !host || !candidates.length)
                  : !removing && !name.trim())
              }
            >
              {generating
                ? gt`Suggesting groups…`
                : noMatches
                  ? gt`Done`
                  : organizing
                    ? proposals
                      ? gt`Apply groups`
                      : gt`Suggest groups`
                    : removing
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
