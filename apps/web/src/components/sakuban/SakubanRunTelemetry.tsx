import { useAtomValue } from "@effect/atom-react";
import { percentOf, summarizeHostStorage } from "@t3tools/client-runtime/host-storage";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { RuntimeSubagentStatus } from "@t3tools/client-runtime/state/subagentRuntime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type {
  HostPressureLevel,
  HostResourcesSnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import type { SakubanThreadRunTelemetry } from "@t3tools/contracts/sakuban";
import {
  type LimitPace,
  type LimitPoolWindow,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
  windowLimitsModel,
} from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, part, plural, T, Var, useGT, useMessages } from "gt-react";
import { useState, useSyncExternalStore } from "react";

import { AgentElapsed } from "~/components/chat/AgentElapsed";
import { ProviderInstanceIcon } from "~/components/chat/ProviderInstanceIcon";
import { UsageRow, type UsageTone } from "~/components/chat/ThreadDetailsUsage";
import {
  nextPoolReset,
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
} from "~/components/chat/ThreadDetailsUsage.logic";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useClientSettings, usePrimarySettings } from "~/hooks/useSettings";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { formatContextWindowTokens } from "~/lib/contextWindow";
import { isPageInView, subscribePageInView } from "~/lib/documentActivity";
import { formatBytes } from "~/lib/formatBytes";
import { useOwnerWindow } from "~/lib/ownerWindow";
import type { ProviderInstanceEntry } from "~/providerInstances";
import { environmentHostPressureAtom, environmentPresentations } from "~/state/presentation";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "~/state/server";
import { formatUpcomingTimestamp } from "~/timestampFormat";

const IDLE_HOST_RESOURCES_ATOM = Atom.make(
  AsyncResult.initial<HostResourcesSnapshot, never>(),
).pipe(Atom.withLabel("sakuban:host-resources:idle"));

const EMPTY_USAGE_LIMIT_SOURCES: UsageLimitSourceSnapshots = [];

const PACE_LABEL: Record<LimitPace, string> = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
};

function toneOf(level: HostPressureLevel | undefined): UsageTone {
  if (level === "severe") return "error";
  if (level === "elevated") return "warning";
  return null;
}

function formatPlatformOs(os: ExecutionEnvironmentPlatformOs | undefined): string | null {
  switch (os) {
    case "darwin":
      return "macOS";
    case "linux":
      return "Linux";
    case "windows":
      return "Windows";
    default:
      return null;
  }
}

function toElapsedStatus(status: string | null | undefined): RuntimeSubagentStatus {
  switch (status) {
    case "preparing":
    case "starting":
    case "running":
      return "running";
    case "queued":
    case "pending":
      return "pending";
    case "waiting_input":
    case "waiting":
      return "waiting";
    case "failed":
    case "error":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    default:
      return "completed";
  }
}

function windowAppliesToModel(
  window: ServerProviderUsageWindow | LimitPoolWindow,
  model: string,
): boolean {
  if (!windowLimitsModel(window, model)) return false;
  if ("members" in window) return true;
  if (window.modelIds !== undefined && !window.modelIds.includes(model)) return false;
  if (window.providerIds !== undefined && !window.providerIds.includes(model.split("/")[0] ?? "")) {
    return false;
  }
  return true;
}

export function SakubanSelectedModelsUsage({
  environmentId,
  workspaceCwd,
  selected,
}: {
  readonly environmentId: EnvironmentId;
  readonly workspaceCwd: string | null;
  readonly selected: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly selection: { readonly instanceId: ProviderInstanceId; readonly model: string };
    readonly entry: ProviderInstanceEntry;
  }>;
}) {
  const gt = useGT();
  const m = useMessages();
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const providers = resolveProvidersForCwd(
    serverConfig?.providers ?? EMPTY_SERVER_PROVIDERS,
    workspaceCwd,
  );
  const sources = serverConfig?.usageLimitSources ?? EMPTY_USAGE_LIMIT_SOURCES;
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);

  const groups: Array<{
    readonly key: string;
    readonly entry: ProviderInstanceEntry;
    readonly modelLabels: Array<string>;
    readonly needsUsageAccess: boolean;
    readonly notice: string | null;
    readonly rows: ReadonlyArray<{
      readonly key: string;
      readonly window:
        | ReturnType<typeof resolveThreadHttpQuotas>[number]["window"]
        | Extract<
            NonNullable<ReturnType<typeof resolveThreadDetailsLimits>>,
            { readonly kind: "pool" }
          >["windows"][number];
      readonly accountLabel: string | undefined;
    }>;
    readonly hasQuotas: boolean;
  }> = [];
  const groupBySignature = new Map<string, (typeof groups)[number]>();

  for (const item of selected) {
    const resolved = resolveThreadDetailsLimits(
      item.selection.instanceId,
      item.selection.model,
      providers,
      sources,
      now,
    );
    const quotas = resolveThreadHttpQuotas(item.selection.instanceId, sources);
    if (!resolved && quotas.length === 0) continue;

    const limits = resolved?.kind === "instance" ? resolved.limits : undefined;
    const notice = limits ? limitsNotice(limits, m) : null;
    const needsUsageAccess = Boolean(limits?.needsUsageAccess);
    const rawWindows =
      resolved?.kind === "pool" ? resolved.windows : notice ? [] : (limits?.windows ?? []);
    const windows = rawWindows.filter((window) =>
      windowAppliesToModel(window, item.selection.model),
    );
    const rows = [
      ...windows.map((window) => ({
        key: `${window.kind}:${window.id}`,
        window,
        accountLabel: undefined,
      })),
      ...quotas,
    ];
    if (!needsUsageAccess && !notice && rows.length === 0) continue;

    // Stable identity key (excluding live usage percentages) so groups merge only when their
    // underlying provider/pool/window identities match and focused rows do not remount on updates.
    const stableKey = JSON.stringify([
      item.selection.instanceId,
      needsUsageAccess,
      notice,
      rows.map(({ key, window, accountLabel }) => [
        key,
        accountLabel ?? null,
        "members" in window
          ? window.members.map((member) => `${member.account.key}:${member.window.id}`).toSorted()
          : null,
      ]),
    ]);

    const existing = groupBySignature.get(stableKey);
    if (existing) {
      if (!existing.modelLabels.includes(item.label)) {
        existing.modelLabels.push(item.label);
      }
      continue;
    }

    const group = {
      key: stableKey,
      entry: item.entry,
      modelLabels: [item.label],
      needsUsageAccess,
      notice,
      rows,
      hasQuotas: quotas.length > 0,
    };
    groupBySignature.set(stableKey, group);
    groups.push(group);
  }

  if (groups.length === 0) return null;

  return (
    <div className="flex flex-col gap-2">
      <span className="text-2xs font-medium text-muted-foreground">
        {showUsed ? gt`Model usage` : gt`Remaining usage`}
      </span>
      <div className="flex flex-col gap-2">
        {groups.map((group) => (
          <div key={group.key} className="flex flex-col gap-0.5">
            <div className="flex min-w-0 items-center gap-1.5 px-1">
              <ProviderInstanceIcon
                driverKind={group.entry.driverKind}
                displayName={group.entry.displayName}
                accentColor={group.entry.accentColor}
                acpRegistryAgentId={group.entry.acpRegistryAgentId}
                acpRegistryIconUrl={group.entry.acpRegistryIconUrl}
                size="compact"
                className="size-3.5"
                iconClassName="size-3.5"
              />
              <span className="truncate text-xs font-medium text-foreground">
                {group.entry.displayName}
              </span>
              <span className="truncate text-2xs text-muted-foreground">
                {group.modelLabels.join(", ")}
              </span>
            </div>
            <div className="grid grid-cols-[auto_minmax(2rem,1fr)_auto] gap-x-2.5 text-xs">
              {group.needsUsageAccess ? (
                <UsageRow
                  opensUsage
                  label={gt({ context: "usage limits row label" })`Limits`}
                  fill={null}
                  tone={null}
                  value={gt`Enable access`}
                  tooltip={
                    <span className="text-foreground">
                      {gt`Allow T3 Code to read usage limits for this provider.`}
                    </span>
                  }
                />
              ) : group.notice && !group.hasQuotas ? (
                <UsageRow
                  opensUsage
                  label={gt({ context: "usage limits row label" })`Limits`}
                  fill={null}
                  tone={null}
                  value={gt`Unavailable`}
                  description={[group.notice]}
                  tooltip={<span className="text-foreground">{group.notice}</span>}
                />
              ) : null}
              {group.rows.map(({ key, window, accountLabel }) => {
                const pool = "members" in window ? window : null;
                const weeklyMembers =
                  pool?.kind === "weekly" && pool.columns.length > 1
                    ? pool.columns.filter((column) => column.window !== null)
                    : null;
                let left = pool ? pool.remainingPercent : remainingPercent(window);
                if (weeklyMembers) {
                  const used = weeklyMembers.reduce(
                    (sum, member) => sum + member.window.usedPercent,
                    0,
                  );
                  left = Math.round(100 - used / weeklyMembers.length);
                }
                const displayed = usageLimitDisplayPercent(left, showUsed);
                const pace = pool ? pool.pace : paceOf(window, now);
                const timeLeft = pool
                  ? pool.paceRemainingPercent
                  : paceRemainingPercent(window, now);
                const next = pool ? nextPoolReset(pool, now) : null;
                const untilReset = pool
                  ? next
                    ? paceRemainingPercent(next.member.window, now)
                    : null
                  : timeLeft;
                const ahead =
                  pace === "ahead" &&
                  left > 0 &&
                  untilReset !== null &&
                  left < untilReset &&
                  untilReset < 100;
                const tone: UsageTone =
                  left <= 10 ? "error" : left <= 20 || ahead ? "warning" : null;
                const tick =
                  timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed);
                const resetsAt =
                  "members" in window ? next?.member.window.resetsAt : window.resetsAt;
                const resetAt = resetsAt ? Date.parse(resetsAt) : Number.NaN;
                const reset =
                  resetsAt && resetAt > now
                    ? {
                        duration: formatDuration(resetAt - now, m),
                        time: formatUpcomingTimestamp(resetsAt, timestampFormat, now, undefined, m),
                      }
                    : null;
                const value = showUsed
                  ? gt`${{ percent: displayed }}% used`
                  : gt`${{ percent: left }}% left`;
                const title = showUsed
                  ? gt`${{ label: window.label }}: ${{ percent: displayed }}% used`
                  : gt`${{ label: window.label }}: ${{ percent: left }}% left`;
                const details = [
                  accountLabel ?? null,
                  pace && timeLeft !== null
                    ? `${m(PACE_LABEL[pace])} · ${gt`${{ timeLeft }}% of the window left`}`
                    : null,
                  reset
                    ? gt`Resets in ${{ duration: reset.duration }} · ${{ time: reset.time }}`
                    : null,
                ].filter((detail): detail is string => detail !== null);

                return (
                  <UsageRow
                    key={key}
                    opensUsage
                    label={window.label}
                    fill={displayed}
                    tick={tick}
                    tone={tone}
                    value={value}
                    ariaValue={value}
                    description={details}
                    tooltip={
                      <>
                        <span className="text-foreground">{title}</span>
                        {details.map((detail) => (
                          <span key={detail} className="text-muted-foreground">
                            {detail}
                          </span>
                        ))}
                      </>
                    }
                  />
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function SakubanHostResourceSummary({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const view = useOwnerWindow();
  const inView = useSyncExternalStore(
    (listener) => subscribePageInView(listener, view),
    () => isPageInView(view),
  );
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const result = useAtomValue(
    inView
      ? serverEnvironment.liveHostResources({ environmentId, input: {} })
      : IDLE_HOST_RESOURCES_ATOM,
  );
  const pressure = useAtomValue(environmentHostPressureAtom, (pressures) =>
    pressures.get(environmentId),
  );
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.get(environmentId)?.connection.phase === "connected",
  );

  const sample = result._tag === "Success" ? result.value : null;
  const [staleSample, setStaleSample] = useState<typeof sample>(null);
  if (!connected && sample !== null && sample !== staleSample) setStaleSample(sample);

  const hasLiveSample = connected && sample !== null && sample !== staleSample;
  if (!hasLiveSample && !serverConfig?.environment) return null;

  const hostLabel = serverConfig?.environment.label?.trim() || gt`Host`;
  const osLabel = formatPlatformOs(serverConfig?.environment.platform?.os);
  const arch = serverConfig?.environment.platform?.arch;
  const specParts: Array<string> = [];
  if (osLabel) specParts.push(osLabel);
  if (arch && arch !== "other") specParts.push(arch);
  if (hasLiveSample) {
    specParts.push(
      gt`${plural(
        { count: sample.cpuCount },
        {
          one: part`${{ count: sample.cpuCount }} CPU`,
          other: part`${{ count: sample.cpuCount }} CPUs`,
        },
      )}`,
    );
    if (sample.totalMemoryBytes > 0) {
      specParts.push(formatBytes(sample.totalMemoryBytes));
    }
  }

  const usedMemory = hasLiveSample ? sample.totalMemoryBytes - sample.availableMemoryBytes : 0;
  const storage = hasLiveSample ? summarizeHostStorage(sample) : null;
  const cpuPercent =
    hasLiveSample && sample.cpuUtilization !== null ? percentOf(sample.cpuUtilization) : null;
  const cpuTone = toneOf(pressure?.cpu);
  const ioTone = toneOf(pressure?.io);
  const ioDetail = gt`Some tasks are waiting for disk reads or writes.`;

  return (
    <div className="flex flex-col gap-1">
      <div className="flex min-w-0 items-baseline justify-between gap-2 px-1">
        <span className="shrink-0 text-2xs font-medium text-muted-foreground">{hostLabel}</span>
        {specParts.length > 0 ? (
          <span className="truncate text-2xs text-muted-foreground/80 tabular-nums">
            {specParts.join(" · ")}
          </span>
        ) : null}
      </div>
      {hasLiveSample ? (
        <div className="grid grid-cols-[auto_minmax(2rem,1fr)_auto] gap-x-2.5 text-xs">
          <UsageRow
            label={gt({ context: "machine load row label" })`CPU`}
            fill={cpuPercent}
            tone={cpuTone}
            muted
            value={cpuPercent === null ? gt`Unavailable` : `${cpuPercent}%`}
            tooltip={
              <span className="text-foreground">
                {cpuTone === null
                  ? gt`${plural(
                      { count: sample.cpuCount },
                      {
                        one: part`${{ count: sample.cpuCount }} CPU`,
                        other: part`${{ count: sample.cpuCount }} CPUs`,
                      },
                    )}`
                  : gt`Some tasks are waiting for a free CPU.`}
              </span>
            }
          />
          <UsageRow
            label={gt({ context: "machine load row label" })`Memory`}
            fill={
              sample.totalMemoryBytes > 0 ? percentOf(usedMemory / sample.totalMemoryBytes) : null
            }
            tone={toneOf(pressure?.memory)}
            muted
            value={`${formatBytes(usedMemory)} / ${formatBytes(sample.totalMemoryBytes)}`}
            tooltip={
              <span className="text-foreground">
                {pressure?.memory === undefined || pressure.memory === "none"
                  ? gt`${{ available: formatBytes(sample.availableMemoryBytes) }} available`
                  : gt`Agents keep waiting while the system frees up memory.`}
              </span>
            }
          />
          {storage !== null ? (
            <UsageRow
              label={gt({ context: "machine load row label" })`Disk`}
              fill={storage.primary.usedPercent}
              tone={toneOf(pressure?.disk)}
              muted
              value={gt`${{ free: formatBytes(storage.primary.freeBytes) }} free`}
              ariaValue={gt`${{ used: formatBytes(storage.primary.usedBytes) }} of ${{ total: formatBytes(storage.primary.totalBytes) }} used, ${{ free: formatBytes(storage.primary.freeBytes) }} free`}
              tooltip={
                <>
                  <span className="text-foreground">
                    {storage.disks.length > 1 && storage.combined !== null
                      ? gt`${{ free: formatBytes(storage.combined.freeBytes) }} free across ${plural(
                          { count: storage.disks.length },
                          {
                            one: part`${{ count: storage.disks.length }} disk`,
                            other: part`${{ count: storage.disks.length }} disks`,
                          },
                        )}`
                      : gt`${{ free: formatBytes(storage.primary.freeBytes) }} free of ${{ total: formatBytes(storage.primary.totalBytes) }}`}
                  </span>
                  <span className="text-muted-foreground">
                    {storage.disks.length > 1 && storage.combined !== null
                      ? gt`${{ used: formatBytes(storage.combined.usedBytes) }} / ${{ total: formatBytes(storage.combined.totalBytes) }} used (${{ percent: storage.combined.usedPercent }}%)`
                      : gt`${{ used: formatBytes(storage.primary.usedBytes) }} / ${{ total: formatBytes(storage.primary.totalBytes) }} used (${{ percent: storage.primary.usedPercent }}%)`}
                  </span>
                </>
              }
            />
          ) : null}
          {ioTone !== null ? (
            <UsageRow
              label={gt({ context: "machine load row label" })`Disk I/O`}
              fill={null}
              tone={ioTone}
              value={
                ioTone === "error"
                  ? gt({ context: "disk I/O wait time" })`High wait time`
                  : gt({ context: "disk I/O wait time" })`Elevated wait time`
              }
              description={[ioDetail]}
              tooltip={ioDetail}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function SakubanRunMetrics({
  thread,
  telemetry,
  variant = "compact",
}: {
  readonly thread: EnvironmentThreadShell;
  readonly telemetry?: SakubanThreadRunTelemetry | null | undefined;
  readonly variant?: "compact" | "detailed";
}) {
  const gt = useGT();
  const locale = useFormattingLocale();

  const matchedTelemetry =
    telemetry !== null &&
    telemetry !== undefined &&
    (thread.latestRun === null ||
      telemetry.runId === null ||
      telemetry.runId === thread.latestRun.runId)
      ? telemetry
      : null;

  const useTelemetryTimes =
    thread.latestRun?.startedAt == null && matchedTelemetry?.startedAt != null;
  const startedAt = useTelemetryTimes
    ? matchedTelemetry.startedAt
    : (thread.latestRun?.startedAt ?? thread.runtime?.activityStartedAt ?? null);
  const completedAt = useTelemetryTimes
    ? matchedTelemetry.completedAt
    : (thread.latestRun?.completedAt ?? matchedTelemetry?.completedAt ?? null);
  const status = toElapsedStatus(thread.latestRun?.status ?? thread.runtime?.status ?? "completed");
  const hasRuntime = startedAt !== null;

  const hasValidUsage =
    matchedTelemetry !== null &&
    matchedTelemetry.usageStatus !== null &&
    matchedTelemetry.usageStatus !== "unavailable";
  const totalTokens = hasValidUsage
    ? (matchedTelemetry.inputTokens ?? 0) + (matchedTelemetry.outputTokens ?? 0)
    : 0;
  const isPartialUsage = hasValidUsage && matchedTelemetry.usageStatus === "partial";
  const formattedTokens = totalTokens > 0 ? formatContextWindowTokens(totalTokens, locale) : null;
  const compactTokens =
    formattedTokens !== null ? (isPartialUsage ? `~${formattedTokens}` : formattedTokens) : null;

  const computeParts: Array<string> = [];
  if (matchedTelemetry?.cpuCores !== null && matchedTelemetry?.cpuCores !== undefined) {
    computeParts.push(gt`${{ cores: matchedTelemetry.cpuCores.toFixed(1) }} CPU`);
  }
  if (matchedTelemetry?.memoryBytes !== null && matchedTelemetry?.memoryBytes !== undefined) {
    computeParts.push(formatBytes(matchedTelemetry.memoryBytes));
  }
  const computeLabel = computeParts.length > 0 ? computeParts.join(" · ") : null;

  if (!hasRuntime && formattedTokens === null && computeLabel === null) {
    return null;
  }

  if (variant === "detailed") {
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-muted-foreground tabular-nums">
        {hasRuntime ? (
          <span>
            <T>
              Runtime{" "}
              <span className="font-medium text-foreground">
                <AgentElapsed
                  environmentId={thread.environmentId}
                  agent={{ status, startedAt, completedAt }}
                />
              </span>
            </T>
          </span>
        ) : null}
        {formattedTokens !== null ? (
          <span>
            <T>
              Tokens{" "}
              <span className="font-medium text-foreground">
                <Var>{isPartialUsage ? `~${formattedTokens}` : formattedTokens}</Var>
              </span>
            </T>
            {isPartialUsage ? (
              <span className="ms-1 text-muted-foreground/80">
                <T>(partial)</T>
              </span>
            ) : null}
            {matchedTelemetry?.inputTokens !== null &&
            matchedTelemetry?.inputTokens !== undefined &&
            matchedTelemetry.outputTokens !== null &&
            matchedTelemetry.outputTokens !== undefined ? (
              <span className="ms-1 text-muted-foreground/80">
                <T>
                  (<Var>{formatContextWindowTokens(matchedTelemetry.inputTokens, locale)}</Var> in /{" "}
                  <Var>{formatContextWindowTokens(matchedTelemetry.outputTokens, locale)}</Var> out)
                </T>
              </span>
            ) : null}
          </span>
        ) : null}
        {computeLabel !== null ? (
          <span>
            <T>
              Compute{" "}
              <span className="font-medium text-foreground">
                <Var>{computeLabel}</Var>
              </span>
            </T>
          </span>
        ) : null}
      </div>
    );
  }

  return (
    <span className="hidden shrink-0 items-center gap-1 text-2xs text-muted-foreground tabular-nums @3xs:inline-flex">
      {hasRuntime ? (
        <AgentElapsed
          environmentId={thread.environmentId}
          agent={{ status, startedAt, completedAt }}
          compact
        />
      ) : null}
      {compactTokens !== null ? (
        <>
          {hasRuntime ? <span aria-hidden>·</span> : null}
          <span>
            <T>
              <Var>{compactTokens}</Var> tok
            </T>
          </span>
        </>
      ) : null}
      {computeLabel !== null ? (
        <>
          {hasRuntime || compactTokens !== null ? <span aria-hidden>·</span> : null}
          <span>{computeLabel}</span>
        </>
      ) : null}
    </span>
  );
}
