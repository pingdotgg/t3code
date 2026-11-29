import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  deriveLatestContextWindowSnapshot,
  latestProviderTurnTokenUsage,
} from "@t3tools/client-runtime/state/context-window";
import { deriveActiveSteps } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import { turnChanges, turnHasChanges } from "@t3tools/client-runtime/state/thread-repositories";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/models";
import type {
  OrchestrationV2ProjectedTurnItem,
  ScopedThreadRef,
  ServerProvider,
} from "@t3tools/contracts";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { paceRemainingPercent, remainingPercent } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import { T, useGT } from "gt-react";
import {
  ActivityIcon,
  CheckIcon,
  CircleIcon,
  CodeIcon,
  GitBranchIcon,
  LayersIcon,
  MessageSquareIcon,
  TerminalIcon,
} from "lucide-react";
import { useId } from "react";
import { cn } from "~/lib/utils";
import {
  useAssistantMessageText,
  useQuietThreadProjection,
  useThreadCheckpointSummaries,
  useTimelineVisibleTurnItems,
} from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { vcsEnvironment } from "~/state/vcs";
import { ProjectFavicon } from "../ProjectFavicon";
import { TvLedContextMeter } from "../usage/LedQuotaMeter";
import {
  AMBIENT_KICKER,
  AMBIENT_MUTED,
  AMBIENT_PANEL,
  AmbientProviderIcon,
  AmbientQuotaPool,
  AmbientQuotaReading,
  useAmbientNow,
} from "./TvAmbientShared";

const WORKING = new Set(["queued", "preparing", "starting", "running", "waiting"]);

export function isAmbientMissionActive(shell: EnvironmentThreadShell) {
  return (
    shell.hasPendingApprovals ||
    shell.hasPendingUserInput ||
    shell.source.pendingRuntimeRequest !== null ||
    shell.source.activityRunStatus != null ||
    WORKING.has(shell.source.status)
  );
}

export function resolveAmbientMission(
  shell: EnvironmentThreadShell,
  projects: readonly EnvironmentProject[],
  providers: readonly ServerProvider[] | undefined,
) {
  const ref = scopeThreadRef(shell.environmentId, shell.id);
  const project = projects.find(
    (entry) => entry.environmentId === shell.environmentId && entry.id === shell.projectId,
  );
  const provider = providers?.find((entry) => entry.instanceId === shell.modelSelection.instanceId);
  return { shell, ref, key: scopedThreadKey(ref), project, provider };
}

export type AmbientMission = ReturnType<typeof resolveAmbientMission>;
type FileRow = ThreadStructureVisibleTurnItem & {
  item: Extract<ThreadStructureVisibleTurnItem["item"], { type: "file_change" }>;
};
type Steps = ReturnType<typeof deriveActiveSteps>;
const isFileChange = (row: ThreadStructureVisibleTurnItem): row is FileRow =>
  row.item.type === "file_change";

export function AmbientSession({
  missions,
  recent,
  focus,
}: {
  missions: readonly AmbientMission[];
  recent: readonly AmbientMission[];
  focus: AmbientMission | undefined;
}) {
  const gt = useGT();
  const mission = focus ?? missions[0]!;
  const { shell, ref, project, provider } = mission;
  const data = useQuietThreadProjection(ref)?.projection;
  const runId = shell.runtime?.activeRunId ?? shell.latestRun?.runId ?? null;
  const steps = deriveActiveSteps(data?.visibleTurnItems ?? [], runId, data?.runs ?? []);
  const changes = (data?.visibleTurnItems ?? []).filter(
    (row): row is FileRow =>
      row.visibility === "local" && isFileChange(row) && row.item.runId === runId,
  );
  const checkpoint = useThreadCheckpointSummaries(focus ? null : ref).findLast(
    (entry) => entry.runId === runId && turnHasChanges(entry),
  );
  const cwd = shell.worktreePath ?? project?.workspaceRoot;
  const { data: status } = useEnvironmentQuery(
    cwd
      ? vcsEnvironment.status({
          environmentId: ref.environmentId,
          input: { cwd, includeRemote: false },
        })
      : null,
  );
  const git = status?.isRepo ? status.workingTree : undefined;
  const providerThread = data?.providerThreads.find(
    (entry) => entry.id === shell.activeProviderThreadId,
  );
  const usage = data
    ? latestProviderTurnTokenUsage(data.providerTurns, data, providerThread)
    : null;
  const context = data
    ? deriveLatestContextWindowSnapshot(data.visibleTurnItems, usage, providerThread)
    : null;
  const captured = checkpoint ? turnChanges(checkpoint).totals : undefined;
  const additions = changes.reduce((sum, { item }) => sum + (item.additions ?? 0), 0);
  const removals = changes.reduce((sum, { item }) => sum + (item.deletions ?? 0), 0);
  const diff = captured
    ? { insertions: captured.additions, deletions: captured.deletions }
    : additions || removals
      ? { insertions: additions, deletions: removals }
      : git;
  const fileCount =
    captured?.count ??
    (changes.length
      ? new Set(
          changes.flatMap(({ item }) => item.changes?.map(({ path }) => path) ?? [item.fileName]),
        ).size
      : (git?.files.length ?? 0));
  const label = provider?.displayName ?? provider?.driver ?? shell.modelSelection.instanceId;
  const model =
    provider?.models.find(({ slug }) => slug === shell.modelSelection.model)?.name ??
    shell.modelSelection.model;
  const contextTokens =
    context?.usedTokens == null
      ? "–"
      : `${formatTokens(context.usedTokens)} / ${context.maxTokens == null ? "–" : formatTokens(context.maxTokens)}`;

  if (focus) {
    return (
      <section
        data-tv-ambient-view="session"
        aria-label={gt("Live session stream")}
        data-tv-ambient-motion="enter"
        className="grid min-h-0 min-w-0 grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)] gap-3 2xl:gap-5"
      >
        <div
          className={`${AMBIENT_PANEL} silk-hairline-top grid grid-rows-[auto_minmax(0,1fr)] gap-3 p-4 2xl:gap-5 2xl:p-6`}
        >
          <div className="min-w-0 border-b border-(--silk-soft-edge) pb-3">
            <p className={AMBIENT_KICKER}>
              <T>Live session stream</T>
            </p>
            <MissionIdentity mission={mission} />
          </div>
          <AmbientConversation thread={ref} provider={provider} label={label} />
        </div>
        <div className="grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)_auto] gap-3 2xl:gap-4">
          <section className={`${AMBIENT_PANEL} p-3 2xl:p-5`}>
            <AmbientSteps steps={steps} limit={3} />
          </section>
          <section className={`${AMBIENT_PANEL} flex flex-col gap-2 p-3 2xl:p-5`}>
            <h2 className="flex items-center gap-2 font-semibold">
              <CodeIcon className="size-4 text-(--silk-cyan)" aria-hidden="true" />
              <T>Live file changes</T>
            </h2>
            <div className="flex min-h-0 flex-1 flex-col gap-2">
              {changes.length ? (
                <AmbientPatch thread={ref} row={changes.at(-1)!} />
              ) : git?.files.length ? (
                <ul className="grid gap-1 font-mono text-xs 2xl:text-sm">
                  {git.files.slice(0, 3).map((file) => (
                    <li key={file.path} className="flex min-w-0 justify-between gap-2">
                      <span className="truncate">{file.path}</span>
                      <DiffCount insertions={file.insertions} deletions={file.deletions} />
                    </li>
                  ))}
                </ul>
              ) : (
                <p className={`${AMBIENT_MUTED} text-sm`}>
                  <T>No file changes reported.</T>
                </p>
              )}
            </div>
          </section>
          <section
            data-tv-ambient-quota
            className={`${AMBIENT_PANEL} grid gap-2 p-3 2xl:gap-3 2xl:p-5`}
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-semibold">{model}</span>
              <MissionStatus shell={shell} />
            </div>
            <div className="grid grid-cols-2 items-center gap-3">
              <div className="grid min-w-0 gap-1 px-1">
                <p className={`${AMBIENT_MUTED} truncate text-xs`}>
                  <T>Context window</T>
                </p>
                <p className="truncate font-mono text-xs 2xl:text-sm">{contextTokens}</p>
                {context?.usedPercentage != null ? (
                  <TvLedContextMeter
                    ariaLabel={gt("Context window")}
                    usedPercent={context.usedPercentage}
                  />
                ) : null}
              </div>
              <SessionQuota mission={mission} name={label} />
            </div>
          </section>
        </div>
      </section>
    );
  }

  return (
    <section
      data-tv-ambient-view="overview"
      aria-label={gt("Active mission overview")}
      data-tv-ambient-motion="enter"
      className="grid min-h-0 min-w-0 grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)] gap-3 2xl:gap-5"
    >
      <section
        className={`${AMBIENT_PANEL} silk-hairline-top grid min-h-0 grid-rows-[auto_minmax(0,1fr)_auto] gap-3 bg-(image:--tv-ambient-hero-bg) p-4 2xl:gap-5 2xl:p-7`}
      >
        <div className="min-w-0">
          <div className="flex items-center justify-between gap-3">
            <p className={AMBIENT_KICKER}>
              <T>Active mission overview</T>
            </p>
            <MissionElapsed
              startedAt={shell.latestRun?.startedAt ?? shell.runtime?.activityStartedAt ?? null}
            />
          </div>
          <MissionIdentity mission={mission} />
        </div>
        <div className="grid min-h-0 grid-cols-[minmax(0,.84fr)_minmax(0,1fr)] items-center gap-4 2xl:gap-6">
          <AmbientDial steps={steps} />
          <AmbientSteps steps={steps} limit={5} />
        </div>
        <dl className="grid grid-cols-3 divide-x divide-(--silk-soft-edge) border-t border-(--silk-soft-edge) pt-3 2xl:pt-4">
          <div className="min-w-0 pe-2">
            <dt className={`${AMBIENT_MUTED} truncate text-xs 2xl:text-sm`}>
              <T>Workspace changes</T>
            </dt>
            <dd className="truncate font-semibold">
              {diff ? <DiffCount insertions={diff.insertions} deletions={diff.deletions} /> : "–"}
            </dd>
          </div>
          <div className="min-w-0 px-3">
            <dt className={`${AMBIENT_MUTED} truncate text-xs 2xl:text-sm`}>
              <T>Changed files</T>
            </dt>
            <dd className="font-semibold">{fileCount}</dd>
          </div>
          <div className="min-w-0 ps-3">
            <dt className={`${AMBIENT_MUTED} truncate text-xs 2xl:text-sm`}>
              <T>Context window</T>
            </dt>
            <dd className="truncate font-mono text-sm font-semibold 2xl:text-base">
              {contextTokens}
            </dd>
          </div>
        </dl>
      </section>
      <div className="grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)_auto] gap-3 2xl:gap-4">
        <h2 className="flex min-w-0 items-center gap-2 font-semibold">
          <ActivityIcon className="size-4 shrink-0 text-(--silk-cyan)" aria-hidden="true" />
          <T>Active sessions</T>
          <span className={`${AMBIENT_MUTED} ms-auto font-mono text-sm`}>{missions.length}</span>
        </h2>
        <div className="flex min-h-0 flex-col justify-start gap-2 overflow-y-auto overscroll-contain 2xl:gap-3">
          {missions.slice(0, 4).map((entry) => (
            <MissionCard key={entry.key} mission={entry} />
          ))}
          {recent.length ? (
            <>
              <h3 className={`${AMBIENT_MUTED} mt-1 shrink-0 text-xs 2xl:text-sm`}>
                <T>Recently completed</T>
              </h3>
              {recent.map((entry) => (
                <MissionCard key={entry.key} mission={entry} completed />
              ))}
            </>
          ) : null}
        </div>
        <AmbientQuotaPool />
      </div>
    </section>
  );
}

function MissionIdentity({ mission: { shell, project, provider } }: { mission: AmbientMission }) {
  return (
    <div className="mt-2 flex min-w-0 items-center gap-3 2xl:gap-4">
      <span className="grid size-11 shrink-0 place-items-center rounded-xl border border-(--silk-glass-border) bg-(--silk-surface-selected) 2xl:size-14">
        {project ? (
          <ProjectFavicon project={project} className="size-7 2xl:size-9" />
        ) : (
          <LayersIcon className="size-6 text-(--silk-violet)" aria-hidden="true" />
        )}
      </span>
      <div className="min-w-0 flex-1">
        <div className={`${AMBIENT_MUTED} flex min-w-0 items-center gap-2 text-xs 2xl:text-sm`}>
          {provider ? (
            <AmbientProviderIcon
              driver={provider.driver}
              name={provider.displayName ?? provider.driver}
              provider={provider}
            />
          ) : null}
          {project ? <span className="max-w-1/2 truncate">{project.title}</span> : null}
          {shell.branch ? (
            <span className="flex min-w-0 items-center gap-1 font-mono">
              <GitBranchIcon className="size-3 shrink-0" aria-hidden="true" />
              <span className="truncate">{shell.branch}</span>
            </span>
          ) : null}
        </div>
        <h2
          className="line-clamp-2 text-2xl 2xl:text-4xl leading-tight font-semibold tracking-tight"
          dir="auto"
        >
          {shell.title}
        </h2>
      </div>
    </div>
  );
}

function MissionCard({
  mission: { shell, project, provider },
  completed = false,
}: {
  mission: AmbientMission;
  completed?: boolean;
}) {
  return (
    <article
      className={cn(
        AMBIENT_PANEL,
        "flex shrink-0 items-center gap-3 px-3.5 py-2 2xl:px-5",
        completed && AMBIENT_MUTED,
      )}
    >
      {project ? <ProjectFavicon project={project} className="size-8 2xl:size-10" /> : null}
      <div className="min-w-0 flex-1">
        {project ? (
          <p className={`${AMBIENT_MUTED} truncate text-xs 2xl:text-sm`}>{project.title}</p>
        ) : null}
        <h3 className="truncate font-semibold" dir="auto">
          {shell.title}
        </h3>
        {!completed && shell.source.latestVisibleMessage?.text ? (
          <p className={`${AMBIENT_MUTED} truncate text-xs 2xl:text-sm`} dir="auto">
            {shell.source.latestVisibleMessage.text}
          </p>
        ) : null}
      </div>
      {provider ? (
        <AmbientProviderIcon
          driver={provider.driver}
          name={provider.displayName ?? provider.driver}
          provider={provider}
        />
      ) : null}
      {completed ? (
        <CheckIcon className="size-4 shrink-0" aria-hidden="true" />
      ) : (
        <MissionStatus shell={shell} />
      )}
    </article>
  );
}

function MissionStatus({ shell }: { shell: EnvironmentThreadShell }) {
  const pending =
    shell.hasPendingApprovals ||
    shell.hasPendingUserInput ||
    shell.source.pendingRuntimeRequest !== null;
  return (
    <span
      className={cn(
        "flex max-w-[45%] shrink-0 items-center gap-1.5 rounded-full border border-current/25 px-2 py-1 text-xs",
        pending ? "text-(--silk-amber)" : "text-(--silk-green)",
      )}
    >
      <span
        className="size-1.5 shrink-0 rounded-full bg-current shadow-(--silk-violet-glyph-glow)"
        aria-hidden="true"
      />
      <span className="truncate">{pending ? <T>Awaiting input</T> : <T>In progress</T>}</span>
    </span>
  );
}

function MissionElapsed({ startedAt }: { startedAt: string | null }) {
  const now = useAmbientNow();
  if (!startedAt) return null;
  const seconds = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000));
  const elapsed = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((segment) => String(segment).padStart(2, "0"))
    .join(":");
  return (
    <span className={`${AMBIENT_MUTED} shrink-0 font-mono text-xs 2xl:text-sm`}>{elapsed}</span>
  );
}

function AmbientDial({ steps }: { steps: Steps }) {
  const gt = useGT();
  const gradient = useId();
  const percent = steps ? Math.round((steps.completedCount / steps.total) * 100) : 0;
  return (
    <div className="relative isolate grid aspect-square h-full max-h-[clamp(13rem,23vw,25rem)] max-w-full place-items-center justify-self-center">
      <svg aria-hidden="true" className="absolute inset-0 size-full" viewBox="0 0 200 200">
        <defs>
          <linearGradient id={gradient}>
            <stop stopColor="var(--silk-rose)" />
            <stop offset=".52" stopColor="var(--silk-violet)" />
            <stop offset="1" stopColor="var(--silk-cyan)" />
          </linearGradient>
        </defs>
        <circle
          cx="100"
          cy="100"
          r="95"
          fill="none"
          stroke="var(--silk-glass-border)"
          strokeDasharray="1 4"
        />
        <circle
          cx="100"
          cy="100"
          r="83"
          fill="none"
          stroke="var(--silk-soft-edge)"
          strokeWidth="11"
        />
        <circle cx="100" cy="100" r="67" fill="none" stroke="var(--silk-soft-edge)" />
        <circle
          cx="100"
          cy="100"
          r="83"
          pathLength="100"
          fill="none"
          stroke={`url(#${gradient})`}
          strokeWidth="11"
          strokeLinecap="round"
          strokeDasharray="100"
          strokeDashoffset={100 - percent}
          key={percent}
          transform="rotate(-90 100 100)"
          data-tv-ambient-motion="draw"
          className="drop-shadow-(--silk-violet-glyph-glow)"
        />
      </svg>
      <div className="z-10 grid justify-items-center gap-1 text-center">
        <p className={`${AMBIENT_MUTED} text-xs font-semibold 2xl:text-base`}>
          {steps
            ? gt("Step {current}/{total}", { current: steps.currentNumber, total: steps.total })
            : gt("Live progress")}
        </p>
        <p className="text-5xl 2xl:text-7xl leading-none font-light tracking-tighter tabular-nums">
          {steps ? `${percent}%` : "–"}
        </p>
      </div>
    </div>
  );
}

function AmbientSteps({ steps, limit }: { steps: Steps; limit: number }) {
  const first = steps ? Math.max(0, Math.min(steps.currentNumber - 2, steps.total - limit)) : 0;
  return (
    <section className="grid min-w-0 gap-2">
      <h2 className="flex items-center gap-2 font-semibold">
        <ActivityIcon className="size-4 shrink-0 text-(--silk-violet)" aria-hidden="true" />
        <T>Live steps</T>
      </h2>
      {steps ? (
        <>
          <div
            className="h-1 overflow-hidden rounded-full bg-(--silk-surface-selected)"
            aria-hidden="true"
          >
            <div
              className="h-full origin-left rounded-full bg-(image:--silk-accent) motion-safe:transition-transform"
              style={{ transform: `scaleX(${steps.completedCount / steps.total})` }}
            />
          </div>
          <ol className="grid gap-1" start={first + 1}>
            {steps.steps.slice(first, first + limit).map((step) => (
              <li
                key={step.id}
                className={cn(
                  "flex min-w-0 items-center gap-2 rounded-lg border border-transparent px-2 py-1 text-sm 2xl:text-base",
                  step === steps.activeStep && "border-(--silk-selection-edge) bg-tv-selection",
                )}
              >
                {step.status === "completed" ? (
                  <CheckIcon className="size-4 shrink-0 text-(--silk-green)" aria-hidden="true" />
                ) : (
                  <CircleIcon
                    className="size-3.5 shrink-0 text-(--silk-violet)"
                    aria-hidden="true"
                  />
                )}
                <span className="truncate" dir="auto">
                  {step.text}
                </span>
              </li>
            ))}
          </ol>
        </>
      ) : (
        <p className={`${AMBIENT_MUTED} text-sm`}>
          <T>No live checklist reported yet.</T>
        </p>
      )}
    </section>
  );
}

function AmbientConversation({
  thread,
  provider,
  label,
}: {
  thread: ScopedThreadRef;
  provider: ServerProvider | undefined;
  label: string;
}) {
  const rows = useTimelineVisibleTurnItems(thread);
  const promptIndex = rows.findLastIndex(({ item }) => item.type === "user_message");
  const prompt = rows[promptIndex]?.item;
  const recent = rows.slice(promptIndex + 1);
  const messages = recent.filter(({ item }) => item.type === "assistant_message").slice(-2);
  const tools = recent
    .flatMap(({ item }) => {
      switch (item.type) {
        case "command_execution":
          return [{ id: item.id, label: item.input || null }];
        case "file_change":
          return [{ id: item.id, label: item.fileName }];
        case "file_search":
          return [{ id: item.id, label: item.pattern ?? null }];
        case "web_search":
          return [{ id: item.id, label: item.patterns?.[0] ?? null }];
        case "dynamic_tool":
          return [{ id: item.id, label: item.toolName }];
        default:
          return [];
      }
    })
    .slice(-3);
  return (
    <div className="grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)] gap-3 2xl:gap-4">
      <article className="min-w-0 rounded-xl border border-(--silk-glass-border) bg-(--tv-ambient-prompt) p-3 2xl:p-4">
        <h3 className="mb-1 flex items-center gap-2 text-sm font-semibold text-(--silk-violet)">
          <MessageSquareIcon className="size-4" aria-hidden="true" />
          <T>Latest user prompt</T>
        </h3>
        <p className="line-clamp-2 wrap-anywhere whitespace-pre-wrap" dir="auto">
          {prompt?.type === "user_message" && prompt.text ? (
            prompt.text
          ) : (
            <T>No prompt reported yet.</T>
          )}
        </p>
      </article>
      <article className="flex min-h-0 min-w-0 flex-col gap-2 rounded-xl border border-(--silk-glass-border) border-s-(--silk-violet) bg-(--silk-surface-glass) p-3 2xl:gap-4 2xl:p-4">
        <h3 className="flex shrink-0 items-center gap-2 border-b border-(--silk-soft-edge) pb-2 font-semibold">
          {provider ? (
            <AmbientProviderIcon driver={provider.driver} name={label} provider={provider} />
          ) : null}
          {label}
        </h3>
        <div className="grid min-h-0 flex-1 auto-rows-fr gap-2">
          {messages.length ? (
            messages.map(({ item }) =>
              item.type === "assistant_message" ? (
                <AmbientAgentMessage key={item.id} thread={thread} item={item} />
              ) : null,
            )
          ) : (
            <p className={`${AMBIENT_MUTED} text-sm`}>
              <T>Messages will appear here.</T>
            </p>
          )}
        </div>
        {tools.length ? (
          <ul className="flex min-w-0 shrink-0 gap-2 border-t border-(--silk-soft-edge) pt-2">
            {tools.map((tool) => (
              <li
                key={tool.id}
                className="flex min-w-0 max-w-[240px] items-center gap-1.5 rounded-full border border-(--silk-glass-border) bg-(--silk-surface-glass) px-2 py-1 text-xs"
              >
                <TerminalIcon className="size-3 shrink-0 text-(--silk-cyan)" aria-hidden="true" />
                <span className="min-w-0 truncate">{tool.label ?? <T>Tool activity</T>}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </article>
    </div>
  );
}

function AmbientAgentMessage({
  thread,
  item,
}: {
  thread: ScopedThreadRef;
  item: Extract<OrchestrationV2ProjectedTurnItem["item"], { type: "assistant_message" }>;
}) {
  const text = useAssistantMessageText(item.streaming ? thread : null, item.id) ?? item.text;
  return (
    <div className="min-h-0 min-w-0">
      <p className="line-clamp-4 wrap-anywhere whitespace-pre-wrap 2xl:line-clamp-5" dir="auto">
        {text.length > 1000 ? `…${text.slice(-1000)}` : text}
        {item.streaming ? (
          <span
            className="ms-1 inline-block h-[.8em] w-0.5 rounded-full bg-(--silk-violet) shadow-(--silk-selection-mark)"
            aria-hidden="true"
          />
        ) : null}
      </p>
    </div>
  );
}

function AmbientPatch({ thread, row }: { thread: ScopedThreadRef; row: FileRow }) {
  const query = useEnvironmentQuery(
    row.item.diffStr || row.item.oldStr !== undefined || row.item.newStr !== undefined
      ? null
      : orchestrationEnvironment.turnItem({
          environmentId: thread.environmentId,
          input: {
            threadId: row.sourceThreadId,
            itemId: row.sourceItemId,
            revision: DateTime.formatIso(row.item.updatedAt),
          },
        }),
  );
  const item = query.data?.item;
  const file = item?.type === "file_change" ? item : row.item;
  const patch = file.diffStr;
  const source = patch
    ? patch
        .slice(0, 8000)
        .split("\n")
        .filter((line) => /^[+-]/.test(line) && !/^(\+\+\+|---)/.test(line))
    : [
        ...(file.oldStr
          ?.slice(0, 1000)
          .split("\n")
          .slice(0, 2)
          .map((line) => `-${line}`) ?? []),
        ...(file.newStr
          ?.slice(0, 1000)
          .split("\n")
          .slice(0, 2)
          .map((line) => `+${line}`) ?? []),
      ];
  const lines = source.slice(0, 4).map((line, index) => ({ line, lineNumber: index + 1 }));
  return (
    <>
      <p className="flex min-w-0 justify-between gap-2 font-mono text-xs 2xl:text-sm">
        <span className="truncate">{row.item.fileName}</span>
        <DiffCount insertions={row.item.additions ?? 0} deletions={row.item.deletions ?? 0} />
      </p>
      {lines?.length ? (
        <div className="min-w-0 rounded-lg border border-(--silk-soft-edge) bg-(--silk-surface-deep) py-1 font-mono text-xs 2xl:text-sm">
          {lines.map(({ line, lineNumber }) => (
            <p
              key={lineNumber}
              className={cn(
                "truncate whitespace-pre px-2",
                line.startsWith("+")
                  ? "bg-diff-addition/15 text-(--silk-green)"
                  : "bg-diff-deletion/15 text-(--silk-rose)",
              )}
            >
              {line}
            </p>
          ))}
        </div>
      ) : null}
    </>
  );
}

function DiffCount({ insertions, deletions }: { insertions: number; deletions: number }) {
  return (
    <span className="inline-flex shrink-0 gap-2 font-mono tabular-nums">
      <span className="text-(--silk-green)">+{insertions}</span>
      <span className="text-(--silk-rose)">−{deletions}</span>
    </span>
  );
}

function SessionQuota({
  mission: { shell, provider },
  name,
}: {
  mission: AmbientMission;
  name: string;
}) {
  const now = useAmbientNow();
  const window = provider?.usageLimits?.windows.find(
    (entry) => !entry.modelIds || entry.modelIds.includes(shell.modelSelection.model),
  );
  return window && provider ? (
    <AmbientQuotaReading
      icon={<AmbientProviderIcon driver={provider.driver} name={name} provider={provider} />}
      name={name}
      label={window.label}
      remaining={remainingPercent(window)}
      pace={paceRemainingPercent(window, now)}
      now={now}
      compact
    />
  ) : (
    <p className={`${AMBIENT_MUTED} text-xs`}>
      <T>No quota data reported</T>
    </p>
  );
}
