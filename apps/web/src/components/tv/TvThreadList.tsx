import { Popover } from "@base-ui/react/popover";
import { dismissTvOverlayOnClick, useTvBackHandler } from "./tvOverlayBack";
import { Link } from "@tanstack/react-router";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedProjectKey,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
  sortSettledThreads,
  toSortableTimestamp,
} from "@t3tools/client-runtime/state/thread-sort";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  type ScopedThreadRef,
  type ServerProvider,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, plural, part } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  CircleDotIcon,
  FolderIcon,
  FolderOpenIcon,
  ListFilterIcon,
  LoaderCircleIcon,
  MessageCircleQuestionMarkIcon,
  PinIcon,
  PlusIcon,
  Undo2Icon,
} from "lucide-react";
import { useId, useRef, useState } from "react";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useThreadActions } from "~/hooks/useThreadActions";
import { cn } from "~/lib/utils";
import { useServerConfigs } from "~/state/entities";
import { useEnvironmentIdentities, useEnvironmentProviders } from "~/state/environments";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "~/state/olderSettledShelf";
import { useEnvironmentScope } from "~/state/session";
import { formatRelativeTime } from "~/timestampFormat";
import { searchThreadList } from "@t3tools/client-runtime/state/thread-list";
import { ProjectFavicon } from "../ProjectFavicon";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { toastManager } from "../ui/toast";
import { TvAddProjectModal, useTvProjectTargets } from "./TvAddProjectModal";
import { TvButton, TV_FIELD, TV_MUTED } from "./TvControls";
import { collectTvMissionActivity, isAwaitingInput, isTvThreadWorking } from "./tvMissionActivity";
import { tvFontSize, useTvPreferences } from "./tvPreferences";

const SETTLED_INITIAL = 10;
const SETTLED_STEP = 25;
const projectKey = (project: EnvironmentProject) =>
  scopedProjectKey(scopeProjectRef(project.environmentId, project.id));
const threadProjectKey = (thread: EnvironmentThreadShell) =>
  scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId));
const threadKey = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

type ProjectFilter = { kind: "all" } | { kind: "none" } | { kind: "project"; key: string };
const ALL_PROJECTS: ProjectFilter = { kind: "all" };

export function tvThreadOrder(threads: readonly EnvironmentThreadShell[]) {
  const active = threads
    .filter((thread) => thread.settledOverride !== "settled")
    .map((thread) => ({
      thread,
      activity: toSortableTimestamp(resolveThreadActivityTimestamp(thread) ?? undefined) ?? 0,
    }))
    .sort(
      (a, b) =>
        Number(b.thread.pinnedAt !== null) - Number(a.thread.pinnedAt !== null) ||
        b.activity - a.activity ||
        threadKey(a.thread).localeCompare(threadKey(b.thread)),
    )
    .map(({ thread }) => thread);
  return {
    active,
    settled: sortSettledThreads(threads.filter((thread) => thread.settledOverride === "settled")),
  };
}

export function TvThreadList({
  projects,
  active,
  settled,
  allThreads,
  selected,
  draftProject,
  onSelect,
  onNew,
}: {
  projects: readonly EnvironmentProject[];
  active: readonly EnvironmentThreadShell[];
  settled: readonly EnvironmentThreadShell[];
  allThreads: readonly EnvironmentThreadShell[];
  selected: ScopedThreadRef | null;
  draftProject: EnvironmentProject | undefined;
  onSelect: () => void;
  onNew: (() => void) | undefined;
}) {
  const gt = useGT();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<ProjectFilter>(ALL_PROJECTS);
  const [addingProject, setAddingProject] = useState(false);
  const projectTargets = useTvProjectTargets();
  const [expanded, setExpanded] = useState(false);
  const [limit, setLimit] = useState(SETTLED_INITIAL);
  const settledId = useId();
  const identities = useEnvironmentIdentities();
  const hosts = new Map(identities.map((host) => [host.environmentId, host.label]));
  const namedProjects = projects.filter((project) => !project.isScratch);
  const projectByKey = new Map(namedProjects.map((project) => [projectKey(project), project]));
  const selectedProject = filter.kind === "project" ? projectByKey.get(filter.key) : undefined;
  const validFilter = filter.kind === "project" && !selectedProject ? ALL_PROJECTS : filter;
  const selection = selected ? scopedThreadKey(selected) : null;
  const configs = useServerConfigs();
  const providers = useEnvironmentProviders();
  const { settleThread, unsettleThread } = useThreadActions();
  const activityByThread = new Map(
    collectTvMissionActivity(allThreads).map(({ key, working, activeChildren }) => [
      key,
      {
        working,
        activeChildren: activeChildren.length,
        childNeedsInput: activeChildren.some(isAwaitingInput),
      },
    ]),
  );
  const term = search.trim();
  const scopes = term
    ? []
    : selectedProject
      ? [{ environmentId: selectedProject.environmentId, projectIds: [selectedProject.id] }]
      : [...configs.keys()]
          .map((environmentId) => ({
            environmentId,
            projectIds:
              validFilter.kind === "all"
                ? null
                : projects.flatMap((project) =>
                    project.isScratch && project.environmentId === environmentId
                      ? [project.id]
                      : [],
                  ),
          }))
          .filter(({ projectIds }) => projectIds === null || projectIds.length > 0);
  const shelf = useOlderSettledShelf({ scopes, expanded, visibleCount: limit });
  const matchesProject = (thread: EnvironmentThreadShell) =>
    validFilter.kind === "all" ||
    (validFilter.kind === "none"
      ? !projectByKey.has(threadProjectKey(thread))
      : threadProjectKey(thread) === validFilter.key);
  const scopedActive = active.filter(matchesProject);
  const scopedSettled = settled.filter(matchesProject);
  const searchMatches = term
    ? new Set(searchThreadList([...scopedActive, ...scopedSettled], term).titleMatches)
    : null;
  const activeRows = searchMatches
    ? scopedActive.filter((thread) => searchMatches.has(thread))
    : scopedActive;
  const settledRows = searchMatches
    ? scopedSettled.filter((thread) => searchMatches.has(thread))
    : scopedSettled;
  const listable = settledRows.filter(shelf.isListed);
  useOlderSettledShelfGrowth(shelf, listable);
  const count = settledRows.length + shelf.unloadedCount(scopedSettled);

  function chooseFilter(next: ProjectFilter) {
    setFilter(next);
    setLimit(SETTLED_INITIAL);
  }

  async function toggleSettlement(thread: ScopedThreadRef, settled: boolean) {
    const result = await (settled ? unsettleThread(thread) : settleThread(thread));
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: settled ? gt`Failed to un-settle thread` : gt`Failed to settle thread`,
      });
    }
  }

  return (
    <>
      <header className="flex shrink-0 items-center gap-1.5 border-b border-(--silk-soft-edge) p-2">
        <input
          type="search"
          aria-label={gt`Search threads`}
          placeholder={gt({ context: "search field placeholder" })`Search`}
          className={`${TV_FIELD} min-h-10 w-full px-2 py-1 text-tv-small`}
          value={search}
          onChange={(event) => {
            setSearch(event.currentTarget.value);
            setLimit(SETTLED_INITIAL);
          }}
        />
        <TvProjectFilter
          projects={namedProjects}
          hosts={hosts}
          filter={validFilter}
          onPick={chooseFilter}
          onAdd={projectTargets.length ? () => setAddingProject(true) : undefined}
        />
        <TvButton
          silk
          compact
          className="min-h-10 shrink-0 gap-1 px-2 whitespace-nowrap"
          aria-label={gt`New thread`}
          disabled={!onNew}
          onClick={onNew}
        >
          <PlusIcon className="size-4" aria-hidden="true" />
          {gt({ context: "new thread toolbar button" })`New`}
        </TvButton>
      </header>
      <nav
        aria-label={gt`Project threads`}
        className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain p-2"
      >
        {draftProject ? (
          <div className="mb-2 flex items-center gap-2 rounded-xl border border-(--silk-selection-edge) bg-(--silk-surface-selected) p-2.5">
            <ProjectFavicon project={draftProject} className="size-5" />
            <div className="min-w-0">
              <T>New thread</T>
              <p className={`${TV_MUTED} truncate text-tv-small`}>{draftProject.title}</p>
            </div>
          </div>
        ) : null}
        <div className="grid gap-1.5">
          {activeRows.map((thread) => (
            <TvThreadCard
              key={threadKey(thread)}
              thread={thread}
              activity={activityByThread.get(threadKey(thread))}
              project={projectByKey.get(threadProjectKey(thread))}
              host={hosts.get(thread.environmentId) ?? thread.environmentId}
              provider={providers
                .get(thread.environmentId)
                ?.find((provider) => provider.instanceId === thread.providerInstanceId)}
              selected={threadKey(thread) === selection}
              onSelect={onSelect}
              onToggleSettlement={configs.has(thread.environmentId) ? toggleSettlement : undefined}
            />
          ))}
        </div>
        {!draftProject && activeRows.length === 0 && count === 0 ? (
          <p className={`${TV_MUTED} p-2`}>
            <T>No threads to show</T>
          </p>
        ) : null}
        {count > 0 ? (
          <div className="mt-2 border-t border-(--silk-soft-edge) pt-2">
            <TvButton
              compact
              className="w-full justify-start"
              aria-expanded={expanded}
              aria-controls={settledId}
              onClick={() => setExpanded(!expanded)}
            >
              <ChevronDownIcon
                className={cn("size-4", !expanded && "-rotate-90")}
                aria-hidden="true"
              />
              {gt({ context: "sidebar section" })`Settled`}
              <span className="text-tv-muted tabular-nums">({count})</span>
            </TvButton>
            <div id={settledId} hidden={!expanded}>
              {expanded ? (
                <div className="mt-1 grid gap-1">
                  {listable.slice(0, limit).map((thread) => (
                    <TvThreadCard
                      key={threadKey(thread)}
                      thread={thread}
                      activity={activityByThread.get(threadKey(thread))}
                      project={projectByKey.get(threadProjectKey(thread))}
                      selected={threadKey(thread) === selection}
                      settled
                      onSelect={onSelect}
                      onToggleSettlement={
                        configs.has(thread.environmentId) ? toggleSettlement : undefined
                      }
                    />
                  ))}
                  {count > limit || shelf.loading || shelf.failed ? (
                    <TvButton
                      compact
                      disabled={shelf.loading}
                      onClick={() => {
                        if (shelf.failed) shelf.retry();
                        else setLimit(limit + SETTLED_STEP);
                      }}
                    >
                      {shelf.loading
                        ? gt`Loading…`
                        : shelf.failed
                          ? gt`Retry`
                          : gt`${plural(
                              { count: Math.min(SETTLED_STEP, count - limit) },
                              {
                                one: part`Show ${{ count: Math.min(SETTLED_STEP, count - limit) }} more`,
                                other: part`Show ${{ count: Math.min(SETTLED_STEP, count - limit) }} more`,
                              },
                            )}`}
                    </TvButton>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </nav>
      {addingProject ? (
        <TvAddProjectModal
          targets={projectTargets}
          activeHost={selected?.environmentId ?? draftProject?.environmentId ?? null}
          onClose={() => setAddingProject(false)}
          onCreated={(project) => {
            chooseFilter({ kind: "project", key: scopedProjectKey(project) });
            setAddingProject(false);
          }}
        />
      ) : null}
    </>
  );
}

function TvProjectFilter({
  projects,
  hosts,
  filter,
  onPick,
  onAdd,
}: {
  projects: readonly EnvironmentProject[];
  hosts: ReadonlyMap<EnvironmentProject["environmentId"], string>;
  filter: ProjectFilter;
  onPick: (filter: ProjectFilter) => void;
  onAdd: (() => void) | undefined;
}) {
  const gt = useGT();
  const [{ tvScale }] = useTvPreferences();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const allProjects = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const term = query.trim().toLocaleLowerCase();
  const shown = projects.filter((project) =>
    [project.title, project.workspaceRoot, hosts.get(project.environmentId)].some((field) =>
      field?.toLocaleLowerCase().includes(term),
    ),
  );
  function setFilterOpen(next: boolean) {
    setOpen(next);
    if (!next) setQuery("");
  }
  const dismiss = () => setFilterOpen(false);
  function pick(next: ProjectFilter) {
    onPick(next);
    dismiss();
  }
  useTvBackHandler(open, dismiss);
  return (
    <Popover.Root
      open={open}
      onOpenChange={(next, details) => {
        if (details.reason === "outside-press") details.cancel();
        else setFilterOpen(next);
      }}
    >
      <Popover.Trigger
        render={<TvButton compact className="relative size-10 shrink-0 p-0" />}
        aria-label={gt`Filter by project`}
      >
        <ListFilterIcon className="size-5" aria-hidden="true" />
        {filter.kind !== "all" ? (
          <span
            aria-hidden="true"
            data-tv-project-filter-active
            className="absolute end-1.5 top-1.5 size-2 rounded-full bg-(--silk-cyan)"
          />
        ) : null}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Backdrop
          className="fixed inset-0 z-50 [-webkit-app-region:no-drag]"
          onPointerDown={(event) => event.preventDefault()}
          onClick={(event) => dismissTvOverlayOnClick(event, dismiss)}
        />
        <Popover.Positioner align="start" sideOffset={8} className="z-50">
          <Popover.Popup
            aria-labelledby={titleId}
            initialFocus={allProjects}
            data-slot="popover-popup"
            className="flex max-h-[min(65dvh,var(--available-height))] w-[min(20rem,var(--available-width))] flex-col gap-2 rounded-2xl p-2 outline-none"
            style={{ "--tv-font": tvFontSize(tvScale) } as React.CSSProperties}
          >
            <Popover.Title id={titleId} className="sr-only">
              {gt`Filter by project`}
            </Popover.Title>
            <input
              type="search"
              className={`${TV_FIELD} min-h-10 w-full py-1 text-tv-small`}
              aria-label={gt`Search projects`}
              placeholder={gt`Search projects...`}
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
            <div
              className="flex min-h-0 flex-col gap-1 overflow-y-auto overscroll-contain"
              role="group"
              aria-label={gt`Project`}
            >
              {onAdd ? (
                <TvButton
                  compact
                  className="min-h-10 shrink-0 justify-start text-start"
                  onClick={() => {
                    dismiss();
                    onAdd();
                  }}
                >
                  <PlusIcon className="size-5 shrink-0 text-(--silk-cyan)" aria-hidden="true" />
                  <T>Add project</T>
                </TvButton>
              ) : null}
              <TvFilterOption
                ref={allProjects}
                selected={filter.kind === "all"}
                onPick={() => pick(ALL_PROJECTS)}
              >
                <FolderOpenIcon className="size-5 shrink-0 text-tv-muted" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{gt`All projects`}</span>
              </TvFilterOption>
              {shown.map((project) => (
                <TvFilterOption
                  key={projectKey(project)}
                  selected={filter.kind === "project" && filter.key === projectKey(project)}
                  onPick={() => pick({ kind: "project", key: projectKey(project) })}
                >
                  <ProjectFavicon project={project} className="size-5" />
                  <span className="min-w-0 flex-1 truncate">
                    {project.title}
                    <span className="block truncate text-xs font-normal text-tv-muted">
                      {hosts.get(project.environmentId)}
                    </span>
                  </span>
                </TvFilterOption>
              ))}
              <TvFilterOption
                selected={filter.kind === "none"}
                onPick={() => pick({ kind: "none" })}
              >
                <FolderIcon className="size-5 shrink-0 text-tv-muted" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{gt`No project`}</span>
              </TvFilterOption>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function TvFilterOption({
  ref,
  selected,
  onPick,
  children,
}: {
  ref?: React.Ref<HTMLButtonElement>;
  selected: boolean;
  onPick: () => void;
  children: React.ReactNode;
}) {
  return (
    <TvButton
      ref={ref}
      compact
      aria-pressed={selected}
      onClick={onPick}
      className="min-h-10 shrink-0 justify-start text-start"
    >
      {children}
      {selected ? (
        <CheckIcon className="ms-auto size-4 shrink-0 text-(--silk-cyan)" aria-hidden="true" />
      ) : null}
    </TvButton>
  );
}

interface TvThreadActivity {
  working: boolean;
  activeChildren: number;
  childNeedsInput: boolean;
}

export function TvThreadCard({
  thread,
  activity,
  project,
  host,
  provider,
  selected,
  settled = false,
  onSelect,
  onToggleSettlement,
}: {
  thread: EnvironmentThreadShell;
  activity?: TvThreadActivity | undefined;
  project: EnvironmentProject | undefined;
  host?: string;
  provider?: ServerProvider | undefined;
  selected: boolean;
  settled?: boolean;
  onSelect: () => void;
  onToggleSettlement?: ((ref: ScopedThreadRef, settled: boolean) => Promise<void>) | undefined;
}) {
  const gt = useGT();
  const ref = scopeThreadRef(thread.environmentId, thread.id);
  const allowed = useEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope);
  const showAction = allowed && onToggleSettlement !== undefined;
  const pendingInput = isAwaitingInput(thread);
  const working = activity?.working ?? isTvThreadWorking(thread);
  const activeChildren = activity?.activeChildren ?? 0;
  const childNeedsInput = activity?.childNeedsInput || thread.pendingSubagentRequest != null;
  const status = (
    <TvThreadActivityIndicator
      thread={thread}
      working={working}
      pendingInput={pendingInput}
      activeChildren={activeChildren}
      childNeedsInput={childNeedsInput}
    />
  );
  const action = settled ? gt`Un-settle thread` : gt`Settle thread`;
  const ActionIcon = settled ? Undo2Icon : CheckIcon;
  const timestamp = settled
    ? resolveSettledThreadTimestamp(thread)
    : resolveThreadActivityTimestamp(thread);
  return (
    <div
      className={cn(
        "relative min-w-0 rounded-xl border border-transparent hover:bg-(--silk-surface-hover) focus-within:bg-(--silk-surface-hover)",
        selected &&
          "silk-hairline-top border-(--silk-selection-edge) bg-tv-selection shadow-(--silk-selection-mark)",
      )}
    >
      <Link
        to="/tv/$environmentId/$threadId"
        params={{ environmentId: ref.environmentId, threadId: ref.threadId }}
        aria-current={selected ? "page" : false}
        onClick={onSelect}
        className={cn(
          "block min-w-0 rounded-[inherit] px-2 py-1.5 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-(--silk-violet)",
          !settled && "py-2",
          settled && showAction && "min-h-9",
        )}
      >
        {settled ? (
          <span
            className={cn(
              "flex min-w-0 items-center gap-1.5 text-tv-small text-tv-muted",
              showAction && "pe-7",
            )}
          >
            {project ? (
              <ProjectFavicon project={project} className="size-[18px] opacity-65" />
            ) : (
              <FolderOpenIcon className="size-[18px] shrink-0" aria-hidden="true" />
            )}
            <span className="min-w-0 flex-1 truncate" dir="auto">
              {thread.title}
            </span>
            <TvThreadLinks thread={thread} />
            {working || activeChildren > 0 || childNeedsInput || pendingInput ? status : null}
            <TvThreadTime timestamp={timestamp} />
          </span>
        ) : (
          <>
            <span
              className={cn(
                "flex h-6 min-w-0 items-center gap-1.5 text-tv-small text-tv-muted",
                showAction && "pe-7",
              )}
            >
              {project ? (
                <ProjectFavicon project={project} className="size-5" />
              ) : (
                <FolderOpenIcon className="size-5 shrink-0" aria-hidden="true" />
              )}
              {thread.pinnedAt ? (
                <PinIcon
                  className="size-3.5 shrink-0 text-(--silk-violet)"
                  aria-label={gt({ context: "sidebar section" })`Pinned`}
                />
              ) : null}
              <span className="min-w-0 flex-1 truncate" dir="auto">
                {project?.title ?? gt`No project`}
              </span>
              <TvThreadTime timestamp={timestamp} />
            </span>
            <span className="mt-0.5 line-clamp-2 leading-snug font-semibold text-tv-ink" dir="auto">
              {thread.title}
            </span>
            <span className="mt-1 flex min-w-0 items-center gap-1.5 text-tv-small text-tv-muted">
              <span className="min-w-0 flex-1 truncate">{host}</span>
              <TvThreadLinks thread={thread} />
              {provider ? (
                <span
                  className="inline-flex shrink-0"
                  role="img"
                  aria-label={provider.displayName ?? provider.driver}
                >
                  <ProviderInstanceIcon
                    driverKind={provider.driver}
                    displayName={provider.displayName ?? provider.driver}
                    accentColor={provider.accentColor}
                    acpRegistryIconUrl={provider.iconUrl}
                    size="compact"
                  />
                </span>
              ) : null}
              {status}
            </span>
          </>
        )}
      </Link>
      {showAction ? (
        <TvSettlementButton
          refTarget={ref}
          settled={settled}
          label={action}
          onToggle={onToggleSettlement}
        >
          <ActionIcon className="size-4" aria-hidden="true" />
        </TvSettlementButton>
      ) : null}
    </div>
  );
}

function TvThreadActivityIndicator({
  thread,
  working,
  pendingInput,
  activeChildren,
  childNeedsInput,
}: TvThreadActivity & {
  thread: EnvironmentThreadShell;
  pendingInput: boolean;
}) {
  const gt = useGT();
  const failed = thread.source.status === "failed";
  const completed = thread.source.status === "completed";
  if (childNeedsInput || activeChildren > 0) {
    const waiting = pendingInput || childNeedsInput;
    const label = childNeedsInput
      ? gt`Subagent needs input`
      : gt`Subagents ${{ count: activeChildren }}`;
    return (
      <span
        role="img"
        aria-label={
          childNeedsInput
            ? label
            : pendingInput
              ? gt`Subagents ${{ count: activeChildren }} · Awaiting input`
              : gt`${plural(
                  { count: activeChildren },
                  {
                    one: part`${{ count: activeChildren }} active subagent`,
                    other: part`${{ count: activeChildren }} active subagents`,
                  },
                )}`
        }
        className={cn(
          "inline-flex min-w-0 items-center gap-1 rounded-full border border-current/30 bg-current/5 px-1.5 font-semibold tabular-nums",
          waiting ? "text-(--silk-amber)" : "text-(--silk-cyan)",
        )}
      >
        {waiting ? (
          <MessageCircleQuestionMarkIcon className="size-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <LoaderCircleIcon
            className="size-3.5 shrink-0 motion-safe:animate-spin"
            aria-hidden="true"
          />
        )}
        <span className="truncate">{label}</span>
      </span>
    );
  }
  if (working && !pendingInput)
    return (
      <LoaderCircleIcon
        className="size-3.5 shrink-0 text-(--silk-violet) motion-safe:animate-spin"
        role="img"
        aria-label={gt({ context: "checklist step status" })`Running`}
      />
    );
  return (
    <span
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        pendingInput
          ? "bg-(--silk-amber)"
          : failed
            ? "bg-(--silk-rose)"
            : completed
              ? "bg-(--silk-green)"
              : "bg-current",
      )}
      role="img"
      aria-label={
        pendingInput
          ? gt`Awaiting input`
          : failed
            ? gt({ context: "thread status" })`Failed`
            : completed
              ? gt({ context: "checklist step status" })`Completed`
              : gt({ context: "thread status" })`Idle`
      }
    />
  );
}

function TvSettlementButton({
  refTarget,
  settled,
  label,
  onToggle,
  children,
}: {
  refTarget: ScopedThreadRef;
  settled: boolean;
  label: string;
  onToggle: (target: ScopedThreadRef, settled: boolean) => Promise<void>;
  children: React.ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <TvButton
      compact
      aria-label={label}
      title={label}
      disabled={busy}
      className="absolute end-1 top-1 z-10 size-7 min-h-0 min-w-0 p-0"
      onClick={async () => {
        setBusy(true);
        await onToggle(refTarget, settled);
        setBusy(false);
      }}
    >
      {children}
    </TvButton>
  );
}

function TvThreadTime({ timestamp }: { timestamp: string | null }) {
  const now = useNowMinute();
  const m = useMessages();
  if (!timestamp) return null;
  const parts = formatRelativeTime(timestamp, Date.parse(`${now}:00.000Z`), m);
  return parts ? (
    <time dateTime={timestamp} className="shrink-0 whitespace-nowrap tabular-nums">
      {parts.suffix === null ? m(msg({ context: "relative time" })`now`) : parts.value}
    </time>
  ) : null;
}

function TvThreadLinks({ thread }: { thread: EnvironmentThreadShell }) {
  const gt = useGT();
  const prs =
    thread.pullRequests.length ||
    Number(Boolean(thread.linkedPullRequest ?? thread.branchPullRequest));
  const issues = thread.issues?.length ?? 0;
  return (
    <>
      {prs ? (
        <span className="inline-flex shrink-0 items-center gap-0.5 tabular-nums">
          <PullRequestGlyph.pullRequest
            className="size-3.5 text-(--silk-violet)"
            role="img"
            aria-label={gt`Pull requests`}
          />
          {prs}
        </span>
      ) : null}
      {issues ? (
        <span className="inline-flex shrink-0 items-center gap-0.5 tabular-nums">
          <CircleDotIcon
            className="size-3.5 text-(--silk-cyan)"
            role="img"
            aria-label={gt`Issues`}
          />
          {issues}
        </span>
      ) : null}
    </>
  );
}
