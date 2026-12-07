import { cn, randomUUID } from "../lib/utils";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  buildThreadGroupCandidates,
  threadGroupEvidenceKey,
  threadGroupEvidenceRequests,
  threadGroupFacts,
  type ThreadGroupMembers,
} from "@t3tools/client-runtime/state/thread-group-context";
import { threadGroups } from "@t3tools/client-runtime/state/thread-groups";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ModelSelection,
  type ThreadGroup,
  type ThreadGroupContext,
  type ThreadGroupEvidence,
  type ThreadGroupSuggestions,
} from "@t3tools/contracts";
import { pickModelSelection } from "@t3tools/shared/model";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { BotIcon, ChevronRightIcon, ListTreeIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { useEnvironmentSettings } from "../hooks/useSettings";
import {
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionState,
} from "../modelSelection";
import { useDelegatedUnderParent, useThreadShells } from "../state/entities";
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
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";

type Thread = EnvironmentThreadShell;
type Environment = ReturnType<typeof useEnvironmentIdentities>[number];
type GroupChange = { readonly thread: Thread; readonly group: ThreadGroup };

interface Props {
  /** The threads Organize may move, as the sidebar lists them. */
  readonly threads: readonly Thread[];
  readonly onApply: (changes: readonly GroupChange[]) => Promise<void>;
  readonly onClose: () => void;
}

interface Proposal {
  readonly group: ThreadGroup;
  /** The position of an existing group in the request, or null for a new group. */
  readonly existing: number | null;
  readonly members: ReadonlyArray<{ readonly thread: Thread; readonly index: number }>;
  readonly reason: string | null;
}

// The threads of one request. The model answers with positions in it.
const MAX_CANDIDATES = 100;

function key(thread: Thread) {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

const plainText = (value: string, length: number) => {
  const text = value.trim();
  return text && text.length <= length && !/\p{Cc}/u.test(text) ? text : null;
};

// The model only proposes. A position outside the request, a second use of a thread, or a group
// too small to exist is dropped here.
function reviewSuggestions(
  result: ThreadGroupSuggestions,
  candidates: readonly Thread[],
  groups: readonly ThreadGroupMembers[],
): Proposal[] {
  const used = new Set<number>();
  const proposals: Proposal[] = [];
  for (const suggestion of result.suggestions) {
    const { existingGroup, threads } = suggestion;
    const existing = existingGroup === null ? null : groups[existingGroup]?.group;
    if (existing === undefined) continue;
    const name = plainText(suggestion.name, 80);
    if (!name) continue;
    const indices = [...new Set(threads)].filter((i) => candidates[i] && !used.has(i));
    if (indices.length < (existing ? 1 : 2)) continue;
    for (const i of indices) used.add(i);
    proposals.push({
      group: existing ?? { id: randomUUID(), name },
      existing: existing ? existingGroup : null,
      members: indices.map((index) => ({ thread: candidates[index]!, index })),
      reason: plainText(suggestion.reason ?? "", 200),
    });
  }
  return proposals;
}

// A pull request as a person names it: the repository path without the forge host.
const pullRequestLabel = (pullRequest: ThreadGroupContext["pullRequests"][number]) =>
  `${pullRequest.repository.slice(pullRequest.repository.indexOf("/") + 1)}#${pullRequest.number}`;

/** Organize: suggests groups from what the threads hold, then applies the ones the user keeps. */
export function ThreadOrganizeDialog(props: Props) {
  const gt = useGT();
  const environments = useEnvironmentIdentities();
  const permitted = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const hosts = environments.filter((env) => permitted.has(env.environmentId));
  const eligible = props.threads.filter((t) => !t.group && permitted.has(t.environmentId));
  if (hosts.length > 0 && eligible.length > 0) {
    return <OrganizeRun {...props} threads={eligible} hosts={hosts} environments={environments} />;
  }
  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{gt`Organize threads`}</DialogTitle>
          <DialogDescription>{gt`No ungrouped threads to organize.`}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" onClick={props.onClose}>
            <T>Done</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function OrganizeRun({
  threads,
  hosts,
  environments,
  onApply,
  onClose,
}: Props & {
  readonly hosts: readonly Environment[];
  readonly environments: readonly Environment[];
}) {
  const gt = useGT();
  const m = useMessages();
  const hostSelectId = useId();
  const primary = usePrimaryEnvironmentId();
  const [hostId, setHostId] = useState(primary);
  const host = hosts.find((env) => env.environmentId === hostId) ?? hosts[0]!;
  // Null runs the machine's own text generation model.
  const [model, setModel] = useState<ModelSelection | null>(null);
  const settings = useEnvironmentSettings(host.environmentId);
  const providers = useEnvironmentProviders().get(host.environmentId);
  const targets = useTextGenerationTargets({
    environmentId: host.environmentId,
    settings,
    providers: (providers ?? []).filter((provider) => provider.supportsTextGeneration !== false),
    projectId: null,
    selections: [model, settings.textGenerationModelSelection],
  });
  const hasModel = targets.entries.some((entry) => entry.enabled && entry.isAvailable);
  // The run names this exact selection, so the model on screen is the model that reads the text.
  const selection = resolveAppModelSelectionState(
    model ? { ...settings, textGenerationModelSelection: model } : settings,
    targets.providers,
    targets.entries,
  );
  const modelOptions = getTextGenerationModelOptionsByInstance(
    settings,
    targets.providers,
    selection.instanceId,
    selection.model,
  );
  const providerName =
    targets.entries.find((entry) => entry.instanceId === selection.instanceId)?.displayName ??
    selection.instanceId;
  const modelName =
    modelOptions.get(selection.instanceId)?.find((option) => option.slug === selection.model)
      ?.name ?? selection.model;

  const permitted = new Set(hosts.map((env) => env.environmentId));
  const label = (environmentId: EnvironmentId) =>
    environments.find((env) => env.environmentId === environmentId)?.label ?? environmentId;
  const shells = useThreadShells();
  const all = filterVisibleThreadListThreads(shells, {
    delegatedUnderParent: useDelegatedUnderParent(),
  });
  // Members this client may read come first: they are the ones that stand for the group.
  const groups = [...threadGroups(all).values()].slice(0, 100).map((members) => ({
    group: members[0]!.group!,
    members: members.toSorted(
      (a, b) => Number(permitted.has(b.environmentId)) - Number(permitted.has(a.environmentId)),
    ),
  }));

  const [step, setStep] = useState<"setup" | "reading" | "suggesting" | "applying">("setup");
  const [error, setError] = useState<string | null>(null);
  // Machines that could not supply their threads, and those the user chose to go on without.
  const [unread, setUnread] = useState<readonly EnvironmentId[]>([]);
  const [skipped, setSkipped] = useState<ReadonlySet<EnvironmentId>>(new Set());
  const [showScope, setShowScope] = useState(false);
  const [review, setReview] = useState<{
    readonly proposals: readonly Proposal[];
    readonly context: ThreadGroupContext;
  } | null>(null);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  // A canceled run must not go on to send what it read.
  const run = useRef(0);
  const readEvidence = useOrchestrationCommand(threadEnvironment.groupEvidence, {
    reportFailure: false,
  });
  const suggest = useOrchestrationCommand(threadEnvironment.suggestGroups, {
    reportFailure: false,
  });

  const inScope = threads.filter((thread) => !skipped.has(thread.environmentId));
  const candidates = inScope.slice(0, MAX_CANDIDATES);
  const machines = [...new Set(candidates.map((thread) => thread.environmentId))];
  const busy = step !== "setup";
  const generating = step === "reading" || step === "suggesting";

  const cancel = () => {
    run.current += 1;
    onClose();
  };

  const generate = async (without: ReadonlySet<EnvironmentId>) => {
    const token = ++run.current;
    const scope = threads
      .filter((thread) => !without.has(thread.environmentId))
      .slice(0, MAX_CANDIDATES);
    setError(null);
    setUnread([]);
    setStep("reading");
    const requests = threadGroupEvidenceRequests(
      scope,
      groups.map(({ group, members }) => ({
        group,
        members: members.filter((member) => permitted.has(member.environmentId)),
      })),
    );
    const reads = await Promise.all(
      [...requests].map(async ([environmentId, threadIds]) => ({
        environmentId,
        result: await readEvidence({ environmentId, input: { threadIds } }),
      })),
    );
    if (run.current !== token) return;
    const evidence = new Map<string, ThreadGroupEvidence>();
    const failed: EnvironmentId[] = [];
    for (const { environmentId, result } of reads) {
      if (result._tag === "Failure") {
        // A machine that only holds group members adds evidence. Its absence blocks nothing.
        if (scope.some((thread) => thread.environmentId === environmentId)) {
          failed.push(environmentId);
        }
        continue;
      }
      for (const thread of result.value.threads) {
        evidence.set(threadGroupEvidenceKey(environmentId, thread.threadId), thread);
      }
    }
    if (failed.length > 0) {
      setUnread(failed);
      setStep("setup");
      return;
    }
    const input = buildThreadGroupCandidates({ candidates: scope, groups, evidence });
    setStep("suggesting");
    const result = await suggest({
      environmentId: host.environmentId,
      input: { ...input, modelSelection: selection },
    });
    if (run.current !== token) return;
    setStep("setup");
    if (result._tag === "Failure") {
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Could not suggest groups.`,
      );
      return;
    }
    if (result.value.usedContext !== true) {
      // An older server ignores the thread content and would group by title alone.
      setError(
        gt`${{ machine: host.label }} runs an older T3 Code that cannot organize by thread content. Update it, or choose another T3 server.`,
      );
      return;
    }
    setReview({
      proposals: reviewSuggestions(result.value, scope, groups),
      context: input.context,
    });
  };

  const included = (proposal: Proposal) =>
    proposal.members.filter(({ thread }) => !excluded.has(key(thread)));
  const selected = review?.proposals.flatMap((proposal) => {
    // An existing group can be renamed or removed while the suggestions are on screen.
    const current =
      proposal.existing === null
        ? proposal.group
        : groups.find(({ group }) => group.id === proposal.group.id)?.group;
    if (!current) return [];
    const members = included(proposal);
    return members.length < (proposal.existing === null ? 2 : 1)
      ? []
      : members.map(({ thread }) => ({ thread, group: current }));
  });
  const noMatches = review?.proposals.length === 0;
  const toggle = (set: ReadonlySet<string>, id: string, on: boolean) => {
    const next = new Set(set);
    if (on) next.add(id);
    else next.delete(id);
    return next;
  };

  const submit = () => {
    if (busy) return;
    if (noMatches) return onClose();
    if (!review) return void generate(skipped);
    if (!selected?.length) return;
    setStep("applying");
    void onApply(selected).then(onClose);
  };

  const threadCount = (count: number) =>
    gt`${plural({ count }, { one: part`${{ count }} thread`, other: part`${{ count }} threads` })}`;
  const unreadCount = threads.filter((thread) => unread.includes(thread.environmentId)).length;
  const skippedCount = threads.length - inScope.length;
  const count = candidates.length;
  const machine = machines.length === 1 ? label(machines[0]!) : null;
  const scopeSummary =
    machine !== null
      ? gt`${plural(
          { count },
          {
            one: part`${{ count }} thread on ${{ machine }}`,
            other: part`${{ count }} threads on ${{ machine }}`,
          },
        )}`
      : gt`${plural(
          { count },
          {
            one: part`${{ count }} thread on ${{ machines: machines.length }} machines`,
            other: part`${{ count }} threads on ${{ machines: machines.length }} machines`,
          },
        )}`;
  const skippedMachines = [...skipped].map(label).join(", ");
  const leftOut = gt`${plural(
    { count: skippedCount },
    {
      one: part`Left out: ${{ count: skippedCount }} thread on ${{ machines: skippedMachines }}.`,
      other: part`Left out: ${{ count: skippedCount }} threads on ${{ machines: skippedMachines }}.`,
    },
  )}`;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && step !== "applying") cancel();
      }}
    >
      <DialogPopup className="sm:max-w-lg">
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
                <BotIcon className="size-4 text-thread-group" />
                {gt`Organize threads`}
              </span>
            </DialogTitle>
            {review ? (
              <DialogDescription>
                {noMatches
                  ? gt`No close matches found.`
                  : gt`Choose which threads to group. New groups need at least two threads.`}
              </DialogDescription>
            ) : null}
          </DialogHeader>
          <DialogPanel>
            {!review ? (
              <div className="flex flex-col gap-3 text-sm">
                <div>
                  <button
                    type="button"
                    aria-expanded={showScope}
                    onClick={() => setShowScope(!showScope)}
                    className="flex cursor-pointer items-center gap-1 text-left font-medium"
                  >
                    <ChevronRightIcon
                      aria-hidden
                      className={cn("size-3.5 shrink-0", showScope && "rotate-90")}
                    />
                    {scopeSummary}
                  </button>
                  {inScope.length > candidates.length ? (
                    <p className="pl-4.5 text-muted-foreground">
                      {gt`The first ${{ count: candidates.length }} of ${{ total: inScope.length }} ungrouped threads in Active, Working, and Pinned.`}
                    </p>
                  ) : null}
                  {showScope ? (
                    <ul className="pt-1 pl-4.5 text-muted-foreground">
                      {machines.map((environmentId) => (
                        <li key={environmentId} className="flex justify-between gap-4">
                          <span className="truncate">{label(environmentId)}</span>
                          <span className="shrink-0">
                            {threadCount(
                              candidates.filter((t) => t.environmentId === environmentId).length,
                            )}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {skippedCount > 0 ? (
                    <p className="pl-4.5 text-muted-foreground">{leftOut}</p>
                  ) : null}
                </div>
                <div className="grid grid-cols-[minmax(max-content,1fr)_minmax(0,15rem)] items-center gap-x-4 gap-y-2.5">
                  <label htmlFor={hostSelectId} className="whitespace-nowrap text-muted-foreground">
                    {gt`T3 server`}
                  </label>
                  {hosts.length > 1 ? (
                    <Select
                      items={hosts.map((h) => ({ value: h.environmentId, label: h.label }))}
                      value={host.environmentId}
                      onValueChange={(id) => {
                        setHostId(id);
                        setModel(null);
                        setError(null);
                      }}
                      disabled={busy}
                    >
                      <SelectTrigger id={hostSelectId} size="sm" aria-label={gt`T3 server`}>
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
                  ) : (
                    <span id={hostSelectId} className="truncate">
                      {host.label}
                    </span>
                  )}
                  <span className="whitespace-nowrap text-muted-foreground">
                    {gt`Model (this run)`}
                  </span>
                  {hasModel ? (
                    <ProviderModelPicker
                      environmentId={host.environmentId}
                      activeInstanceId={selection.instanceId}
                      model={selection.model}
                      lockedProvider={null}
                      instanceEntries={targets.entries}
                      modelOptionsByInstance={modelOptions}
                      disabled={busy}
                      triggerClassName={cn(SETTINGS_PICKER_TRIGGER_CLASSNAME, "w-full text-left")}
                      onInstanceModelChange={(instanceId, next) => {
                        setModel(pickModelSelection(selection, instanceId, next));
                        setError(null);
                      }}
                    />
                  ) : (
                    <span className="text-muted-foreground">{gt`None available`}</span>
                  )}
                </div>
                <p className="text-muted-foreground">
                  {hasModel
                    ? gt`Suggest groups sends thread titles, short message excerpts, pull request details, and which threads messaged each other to ${{ model: modelName }} from ${{ provider: providerName }}, through ${{ machine: host.label }}. Nothing is sent before that, and no thread moves until you apply.`
                    : gt`No provider on ${{ machine: host.label }} can generate text. Choose another T3 server, or enable one in Settings.`}
                </p>
                {generating ? (
                  <p role="status">
                    {step === "reading"
                      ? gt`${plural(
                          { count: candidates.length },
                          {
                            one: part`Reading ${{ count: candidates.length }} thread…`,
                            other: part`Reading ${{ count: candidates.length }} threads…`,
                          },
                        )}`
                      : gt`Waiting for ${{ model: modelName }}…`}
                  </p>
                ) : null}
                {unread.length > 0 ? (
                  <div role="alert" className="flex flex-col items-start gap-2">
                    <p className="text-destructive-foreground">
                      {gt`${plural(
                        { count: unreadCount },
                        {
                          one: part`Could not read ${{ count: unreadCount }} thread on ${{ machines: unread.map(label).join(", ") }}. Nothing was sent.`,
                          other: part`Could not read ${{ count: unreadCount }} threads on ${{ machines: unread.map(label).join(", ") }}. Nothing was sent.`,
                        },
                      )}`}
                    </p>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={candidates.length === unreadCount}
                      onClick={() => {
                        const next = new Set([...skipped, ...unread]);
                        setSkipped(next);
                        void generate(next);
                      }}
                    >
                      {gt`Continue without them`}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
            {review?.proposals.map((proposal) => {
              const members = included(proposal);
              const facts = threadGroupFacts(
                review.context,
                members.map(({ index }) => index),
                proposal.existing,
              );
              const verified = [
                ...(facts.pullRequest ? [gt`Same pull request`] : []),
                ...(facts.exchange ? [gt`Exchanged messages`] : []),
              ];
              return (
                <div key={key(proposal.members[0]!.thread)} className="mb-4 last:mb-0">
                  <div className="flex items-center gap-2 py-1 text-sm font-medium">
                    <ListTreeIcon className="size-4 shrink-0 text-thread-group" />
                    <span className="min-w-0 truncate">{proposal.group.name}</span>
                    <span className="shrink-0 font-normal text-muted-foreground">
                      {threadCount(members.length)}
                    </span>
                  </div>
                  {verified.length > 0 || proposal.reason ? (
                    <p className="pb-1 pl-6 text-sm text-muted-foreground">
                      {verified.length > 0 ? (
                        <span className="font-medium text-foreground">{verified.join(" · ")}</span>
                      ) : null}
                      {verified.length > 0 && proposal.reason ? " · " : null}
                      {proposal.reason}
                    </p>
                  ) : null}
                  {proposal.members.map(({ thread, index }) => {
                    const id = key(thread);
                    const read = review.context.threads[index];
                    const pullRequests = (read?.pullRequests ?? []).flatMap(
                      (position) => review.context.pullRequests[position] ?? [],
                    );
                    const received = review.context.exchanges.find(
                      ({ from, to }) =>
                        "thread" in to &&
                        to.thread === index &&
                        ("thread" in from
                          ? proposal.members.some((member) => member.index === from.thread)
                          : from.group === proposal.existing),
                    );
                    const hasDetail = Boolean(read?.goal || pullRequests.length || received?.text);
                    const open = expanded.has(id);
                    return (
                      <div key={id}>
                        <div className="flex items-center rounded-md hover:bg-accent">
                          <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-1 py-2 text-sm">
                            <Checkbox
                              checked={!excluded.has(id)}
                              disabled={busy}
                              onCheckedChange={(checked) =>
                                setExcluded((current) => toggle(current, id, !checked))
                              }
                            />
                            <span className="min-w-0 flex-1 truncate">{thread.title}</span>
                            {machines.length > 1 ? (
                              <span className="max-w-1/3 truncate text-xs text-secondary-label">
                                {label(thread.environmentId)}
                              </span>
                            ) : null}
                          </label>
                          {hasDetail ? (
                            <button
                              type="button"
                              aria-expanded={open}
                              aria-label={gt`Show why`}
                              onClick={() =>
                                setExpanded((current) => toggle(current, id, !current.has(id)))
                              }
                              className="flex size-8 shrink-0 cursor-pointer items-center justify-center text-muted-foreground"
                            >
                              <ChevronRightIcon
                                aria-hidden
                                className={cn("size-3.5", open && "rotate-90")}
                              />
                            </button>
                          ) : null}
                        </div>
                        {open ? (
                          <div className="flex flex-col gap-1 pr-8 pb-2 pl-7 text-xs text-muted-foreground">
                            {read?.goal ? <p>“{read.goal}”</p> : null}
                            {received?.text ? (
                              <p>
                                {gt`Received from another thread in this group:`} “{received.text}”
                              </p>
                            ) : null}
                            {pullRequests.map((pullRequest) => (
                              <p key={pullRequestLabel(pullRequest)}>
                                <span className="text-foreground">
                                  {pullRequestLabel(pullRequest)}
                                </span>
                                {pullRequest.title ? ` ${pullRequest.title}` : null}
                              </p>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              );
            })}
            {review && skippedCount > 0 ? (
              <p className="mt-2 text-sm text-muted-foreground">{leftOut}</p>
            ) : null}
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
                disabled={step === "applying"}
                onClick={cancel}
              >
                <T>Cancel</T>
              </Button>
            ) : null}
            <Button
              type="submit"
              disabled={
                busy ||
                (!noMatches && (selected ? !selected.length : !hasModel || !candidates.length))
              }
            >
              {step === "reading"
                ? gt`Reading threads…`
                : step === "suggesting"
                  ? gt`Suggesting groups…`
                  : noMatches
                    ? gt`Done`
                    : review
                      ? gt`Apply groups`
                      : unread.length > 0
                        ? gt`Retry`
                        : gt`Suggest groups`}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
