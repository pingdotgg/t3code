import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import {
  type LimitPace,
  type LimitPoolWindow,
  limitPoolNotice,
  paceOf,
  paceRemainingPercent,
  projectRunOut,
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { formatDuration, formatRunsOutIn, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, Var, plural, part } from "gt-react";
import { GaugeIcon, Minimize2Icon, TimerIcon, TrendingUpIcon } from "lucide-react";
import * as Schema from "effect/Schema";
import { useId, useState, type ReactNode } from "react";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironmentScope } from "../../state/session";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { providerClients } from "../settings/providerDriverMeta";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Text } from "../ui/text";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { UsageAccessDialog } from "../usage/UsageAccessDialog";
import { ContextWindowSegments } from "./ContextWindowMeter";
import { contextWindowSegments } from "./compaction.logic";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  foldLimitRows,
  groupLimitRows,
  isWideLimitLabel,
  limitTone,
  nextPoolReset,
  poolSources,
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
} from "./ThreadDetailsUsage.logic";

const PACE_LABEL: Record<LimitPace, string> = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
};

export interface ThreadDetailsUsageInput {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly contextWindow: ContextWindowSnapshot | null;
}

/** Provider limits grouped by provider as plain numbers, colored for low or fast-burning windows. */
export function ThreadDetailsUsage({
  environmentId,
  providerInstanceId,
  model,
  providers,
  sources,
}: Omit<ThreadDetailsUsageInput, "contextWindow"> & { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  // The hub a model routes to pools the accounts it spends, when the instance reads none of its own.
  const resolved = resolveThreadDetailsLimits(providerInstanceId, model, providers, sources, now);
  const quotas = resolveThreadHttpQuotas(providerInstanceId, sources);
  const limits = resolved?.kind === "instance" ? resolved.limits : undefined;
  const ownNotice =
    resolved === null
      ? gt`This provider has not reported usage limits.`
      : limits
        ? limitsNotice(limits, m)
        : null;
  const pool = resolved?.kind === "pool" ? resolved.windows : undefined;
  const activeProvider = providers.find((provider) => provider.instanceId === providerInstanceId);
  const driver = activeProvider?.driver;
  const [folded, setFolded] = useLocalStorage(
    "thread-details:collapsed:Other limits",
    true,
    Schema.Boolean,
  );
  const baseRows = pool
    ? pool.map((pooled) => {
        const from = poolSources(pooled);
        const window = pooledWindow(pooled, now);
        const pace = pooled.pace ?? paceOf(window, now);
        const runsOutBeforeReset =
          remainingPercent(window) > 0 &&
          (pooled.members.length === 1 || pace === "ahead") &&
          projectRunOut(window, now) !== null;
        return {
          key: window.id,
          driver: pooled.members[0]?.account.driver ?? driver,
          window,
          pace,
          paceTimeLeft: pooled.paceRemainingPercent ?? paceRemainingPercent(window, now),
          runsOutBeforeReset,
          accounts: pooled.members.length,
          sources: [...from.hubs, ...(from.signedIn ? [gt`Signed-in accounts`] : [])],
          accountLabel: undefined as string | undefined,
        };
      })
    : (limits?.windows ?? []).map((window) => ({
        key: window.id,
        driver,
        window,
        pace: paceOf(window, now),
        paceTimeLeft: paceRemainingPercent(window, now),
        runsOutBeforeReset: remainingPercent(window) > 0 && projectRunOut(window, now) !== null,
        accounts: 1,
        sources: [] as ReadonlyArray<string>,
        accountLabel: undefined as string | undefined,
      }));
  const quotaRows = quotas.map(({ key, accountLabel, window }) => ({
    key,
    driver,
    window,
    pace: paceOf(window, now),
    paceTimeLeft: paceRemainingPercent(window, now),
    runsOutBeforeReset: remainingPercent(window) > 0 && projectRunOut(window, now) !== null,
    accounts: 1,
    sources: [] as ReadonlyArray<string>,
    accountLabel,
  }));
  const rows = [...baseRows, ...quotaRows];
  const fold = foldLimitRows(rows, model);
  const shown = folded ? fold.shown : rows;
  const groups = groupLimitRows(shown);
  const poolNotice =
    providerInstanceId !== null && ownNotice !== null && !pool
      ? limitPoolNotice(providerInstanceId, providers, sources)
      : null;
  const notice = pool || quotaRows.length > 0 ? null : (poolNotice ?? ownNotice);
  return (
    <ThreadDetailsSection title={gt`Usage limits`} variant="usage">
      {limits?.needsUsageAccess && providerInstanceId !== null && quotaRows.length === 0 ? (
        <UsageAccessRow
          environmentId={environmentId}
          instanceId={providerInstanceId}
          providers={providers}
        />
      ) : notice || !rows.length ? (
        <StatusRow
          label={gt({ context: "usage limits row label" })`Limits`}
          icon={<TimerIcon className="size-4 shrink-0" aria-hidden />}
          value={
            poolNotice && !sources.some((source) => source.error)
              ? gt({ context: "usage limits row value" })`Not linked`
              : gt`Unavailable`
          }
          description={notice ?? gt`No usage windows reported.`}
          tooltip={notice ?? gt`No usage windows reported.`}
          opensUsage
        />
      ) : (
        <div className="flex flex-col gap-1.5">
          {groups.map((group, groupIndex) => {
            const providerLabel =
              group.driver === activeProvider?.driver &&
              !pool &&
              activeProvider?.displayName?.trim()
                ? activeProvider.displayName.trim()
                : group.driver
                  ? (providerClients.get(group.driver)?.label ?? String(group.driver))
                  : gt({ context: "usage limits row label" })`Limits`;
            const maxAccounts = group.rows.reduce((max, row) => Math.max(max, row.accounts), 1);
            return (
              <div key={group.driver ?? "limits"} className="flex flex-col gap-0.5">
                <div className="flex min-h-6 items-center gap-2.5 ps-2.5 pe-1">
                  {group.driver ? (
                    <ProviderInstanceIcon
                      driverKind={group.driver}
                      displayName={providerLabel}
                      size="compact"
                      className="size-4"
                      iconClassName="size-3.5 text-muted-foreground"
                    />
                  ) : null}
                  <span className="min-w-0 truncate text-caption text-muted-foreground">
                    {providerLabel}
                  </span>
                  {maxAccounts > 1 ? (
                    <span className="shrink-0 text-caption text-dim-foreground">
                      <T>
                        <Var>{maxAccounts}</Var> accounts, pooled
                      </T>
                    </span>
                  ) : null}
                  {groupIndex === 0 ? (
                    <span className="ms-auto shrink-0 text-caption text-muted-foreground">
                      {gt({ context: "remaining usage" })`Left`}
                    </span>
                  ) : null}
                </div>
                <div className="grid grid-cols-2 gap-x-3.5 gap-y-0.5 ps-1 -me-0.5">
                  {group.rows.map(
                    ({
                      key,
                      window,
                      pace,
                      paceTimeLeft,
                      runsOutBeforeReset,
                      accounts,
                      sources,
                      accountLabel,
                    }) => (
                      <LimitTile
                        key={key}
                        window={window}
                        pace={pace}
                        paceTimeLeft={paceTimeLeft}
                        runsOutBeforeReset={runsOutBeforeReset}
                        now={now}
                        pooledAccounts={accounts}
                        sources={sources}
                        accountLabel={accountLabel}
                        fullWidth={group.rows.length === 1}
                      />
                    ),
                  )}
                </div>
              </div>
            );
          })}
          {fold.hidden.length > 0 ? (
            <Button
              size="xs"
              variant="ghost-muted"
              aria-expanded={!folded}
              onClick={() => setFolded(!folded)}
              className="ms-0.5 self-start"
            >
              {folded ? gt`Show ${{ count: fold.hidden.length }} more` : gt`Show fewer`}
            </Button>
          ) : null}
        </div>
      )}
    </ThreadDetailsSection>
  );
}

/** Limits that need T3 to read the agent's sign-in, which the user has not allowed yet. */
function UsageAccessRow({
  environmentId,
  instanceId,
  providers,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly providers: readonly ServerProvider[];
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const canAnswer = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  if (provider === undefined) return null;
  return (
    <>
      <div className="flex h-7 min-w-0 items-center gap-2.5 ps-2.5 pe-1 text-meta">
        <TimerIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate">
          {gt({ context: "usage limits row label" })`Limits`}
        </span>
        {canAnswer ? (
          <Button size="xs" variant="secondary" onClick={() => setOpen(true)}>
            {gt({ context: "allow reading an agent's usage limits" })`Set up`}
          </Button>
        ) : (
          <span className="shrink-0 text-muted-foreground">{gt`Unavailable`}</span>
        )}
      </div>
      {open ? (
        <UsageAccessDialog
          prompts={[
            {
              environmentId,
              environmentLabel: "",
              instanceId,
              driver: provider.driver,
            },
          ]}
          onOpenChange={setOpen}
        />
      ) : null}
    </>
  );
}

/** Context fills as tokens are used. Compact follows the composer's real provider command. */
export function ThreadDetailsContext({
  usage,
  onCompact,
  compactUnavailableReason,
}: {
  readonly usage: ContextWindowSnapshot | null;
  readonly onCompact?: (() => void) | undefined;
  /** Why compacting cannot start now; the button stays hoverable to say so. */
  readonly compactUnavailableReason?: string | null | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [collapsed, setCollapsed] = useLocalStorage(
    "thread-details:collapsed:Context breakdown",
    true,
    Schema.Boolean,
  );
  const locale = useFormattingLocale();
  if (!usage) {
    return (
      <ThreadDetailsSection title={gt`Context window`} variant="usage">
        <StatusRow
          label={gt({ context: "context window row label" })`Context`}
          icon={<GaugeIcon className="size-4 shrink-0" aria-hidden />}
          value={gt({ context: "context usage not reported" })`N/A`}
          tooltip={gt`The provider has not reported context usage.`}
        />
      </ThreadDetailsSection>
    );
  }
  const { inputTokens = null, cachedInputTokens = null, outputTokens = null } = usage;
  const maxTokens = usage.maxTokens != null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const used = maxTokens !== null ? Math.max(0, Math.min(100, usage.usedPercentage ?? 0)) : null;
  const usedTokens = formatContextWindowTokens(usage.usedTokens, locale);
  const maxTokensFormatted =
    maxTokens !== null ? formatContextWindowTokens(maxTokens, locale) : null;
  const contextLabel =
    maxTokensFormatted !== null
      ? used !== null
        ? gt`Context: ${{ used: usedTokens }} / ${{ max: maxTokensFormatted }} tokens, ${{ percent: Math.round(used) }}% used`
        : gt`Context: ${{ used: usedTokens }} / ${{ max: maxTokensFormatted }} tokens used`
      : gt`Context: ${{ usedTokens }} tokens used`;
  return (
    <ThreadDetailsSection title={gt`Context window`} variant="usage">
      <Collapsible
        className="flex min-w-0 flex-col"
        open={!collapsed}
        onOpenChange={(open) => setCollapsed(!open)}
      >
        <div className="flex min-w-0 items-center gap-1">
          <Tooltip>
            <CollapsibleTrigger
              aria-label={contextLabel}
              render={
                <TooltipTrigger
                  render={<ThreadDetailsControl part="row" className="min-w-0 flex-1" />}
                />
              }
            >
              <GaugeIcon className="size-4 shrink-0" aria-hidden />
              <span className="min-w-0 truncate">
                {gt({ context: "context window row label" })`Context`}
              </span>
              <span className="flex flex-1 items-center gap-1.5">
                {used !== null ? (
                  <span className="min-w-12 flex-1">
                    <ContextWindowSegments usage={usage} minSegmentWidth={2} />
                  </span>
                ) : null}
                <span
                  className={cn(
                    "shrink-0 text-end tabular-nums text-muted-foreground",
                    used === null && "ms-auto",
                  )}
                >
                  {used !== null ? `${Math.round(used)}%` : usedTokens}
                </span>
              </span>
            </CollapsibleTrigger>
            <TooltipPopup side="left" sideOffset={12}>
              <div className="flex flex-col gap-0.5 text-muted-foreground">
                <span className="text-foreground">{contextLabel}</span>
                {inputTokens !== null ? (
                  <span>
                    {cachedInputTokens !== null && cachedInputTokens > 0
                      ? gt`Input: ${{ tokens: inputTokens.toLocaleString(locale) }}, ${{ cached: cachedInputTokens.toLocaleString(locale) }} cached`
                      : gt`Input: ${{ tokens: inputTokens.toLocaleString(locale) }}`}
                  </span>
                ) : null}
                {outputTokens !== null ? (
                  <span>{gt`Output: ${{ tokens: outputTokens.toLocaleString(locale) }}`}</span>
                ) : null}
              </div>
            </TooltipPopup>
          </Tooltip>
          {onCompact ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="secondary"
                    aria-label={gt`Compact context`}
                    aria-disabled={compactUnavailableReason ? true : undefined}
                    onClick={compactUnavailableReason ? undefined : onCompact}
                  />
                }
              >
                <Minimize2Icon className="size-[13px]" />
              </TooltipTrigger>
              <TooltipPopup side="top">
                {compactUnavailableReason ?? gt`Compact context`}
              </TooltipPopup>
            </Tooltip>
          ) : null}
        </div>
        <CollapsiblePanel>
          <div className="ps-2.5 pe-1">
            <dl className="text-meta">
              {contextWindowSegments(usage, m).map((segment) => (
                <div key={segment.label} className="flex h-8 items-center justify-between gap-2">
                  <dt className="flex min-w-0 items-center gap-2.5">
                    <span className="flex size-4 shrink-0 items-center justify-center">
                      <span aria-hidden className={cn("size-2 rounded-xs", segment.color)} />
                    </span>
                    <span className="truncate">{segment.label}</span>
                  </dt>
                  <dd className="shrink-0 text-caption tabular-nums text-muted-foreground">
                    {segment.tokens.toLocaleString(locale)}
                  </dd>
                </div>
              ))}
              <div className="flex min-h-8 items-center justify-between gap-2">
                <dt className="flex min-w-0 items-center gap-2.5">
                  <span aria-hidden className="size-4 shrink-0" />
                  <span className="truncate">
                    {maxTokens !== null
                      ? gt({ context: "context window tokens" })`Used / max`
                      : gt({ context: "context window tokens" })`Used`}
                  </span>
                </dt>
                <dd className="shrink-0 text-caption tabular-nums text-muted-foreground">
                  {maxTokens !== null
                    ? gt`${{ used: usage.usedTokens.toLocaleString(locale) }} / ${{ max: maxTokens.toLocaleString(locale) }}`
                    : usage.usedTokens.toLocaleString(locale)}
                </dd>
              </div>
            </dl>
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </ThreadDetailsSection>
  );
}

/** A pool's row: the share left across its accounts, and the next of their resets. */
function pooledWindow(pooled: LimitPoolWindow, now: number): ServerProviderUsageWindow {
  const durations = new Set(pooled.members.map((member) => member.window.windowDurationMins));
  const [duration] = durations;
  return {
    id: pooled.id,
    kind: pooled.kind,
    label: pooled.label,
    usedPercent: 100 - pooled.remainingPercent,
    ...(durations.size === 1 && duration !== undefined ? { windowDurationMins: duration } : {}),
    resetsAt: nextPoolReset(pooled, now)?.member.window.resetsAt,
  };
}

function isWeeklyWindow(window: ServerProviderUsageWindow): boolean {
  return (window.windowDurationMins ?? 0) >= 24 * 60 || /week/i.test(window.label);
}

function LimitTile({
  window,
  pace,
  paceTimeLeft,
  runsOutBeforeReset,
  now,
  pooledAccounts,
  sources,
  accountLabel,
  fullWidth,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly pace: LimitPace | null;
  readonly paceTimeLeft?: number | null | undefined;
  readonly runsOutBeforeReset: boolean;
  readonly now: number;
  readonly pooledAccounts: number;
  readonly sources: ReadonlyArray<string>;
  readonly accountLabel?: string | undefined;
  readonly fullWidth: boolean;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const left = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(left, showUsed);
  const timeLeft = paceTimeLeft !== undefined ? paceTimeLeft : paceRemainingPercent(window, now);
  const runsOutText = runsOutBeforeReset ? formatRunsOutIn(window, now, m) : null;
  const tone = limitTone(left, runsOutBeforeReset);
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  const remainingMs = resetsAt - now;
  const resetText =
    window.resetsAt && remainingMs > 0
      ? pooledAccounts > 1
        ? gt`Next reset in ${{ duration: formatDuration(remainingMs, m) }}`
        : gt`Resets in ${{ duration: formatDuration(remainingMs, m) }}`
      : null;
  const weekly = isWeeklyWindow(window);
  const modelLabel =
    weekly && window.id.startsWith("seven_day_")
      ? /^Weekly\s*·\s*(.+)$/i.exec(window.label)?.[1]
      : undefined;
  const displayLabel = modelLabel ?? window.label;
  const wide = fullWidth || isWideLimitLabel(displayLabel);
  const ariaLabel = [
    showUsed
      ? gt`${{ label: window.label }}: ${{ used: displayed }}% used`
      : gt`${{ label: window.label }}: ${{ left }}% left`,
    accountLabel,
    runsOutText,
    !runsOutText && pace ? m(PACE_LABEL[pace]) : null,
    resetText,
    pooledAccounts > 1
      ? gt`${plural(
          { count: pooledAccounts },
          {
            one: part`${{ count: pooledAccounts }} account`,
            other: part`${{ count: pooledAccounts }} accounts`,
          },
        )}`
      : null,
    sources.length > 0 ? gt`From ${{ sources: sources.join(", ") }}` : null,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <div className={cn("min-w-0", wide && "col-span-2")}>
      <Tooltip>
        <TooltipTrigger
          render={
            <Link
              to="/usage"
              aria-label={ariaLabel}
              className="relative flex h-7 w-full min-w-0 items-center justify-between gap-1 rounded-row px-1.5 text-meta outline-none transition-shadow hover:surface-ghost-hover focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-ring"
            />
          }
        >
          <span className="truncate text-foreground">{displayLabel}</span>
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-0.5 tabular-nums",
              tone === "error"
                ? "text-error-foreground"
                : tone === "warning"
                  ? "text-warning-foreground"
                  : "text-strong-foreground",
            )}
          >
            {runsOutBeforeReset ? <TrendingUpIcon className="size-3 shrink-0" aria-hidden /> : null}
            <Text variant="meta" tone="inherit" numeric emphasis>
              {displayed}%
            </Text>
          </span>
        </TooltipTrigger>
        <TooltipPopup side="left" sideOffset={12}>
          <div className="flex flex-col gap-0.5 text-muted-foreground">
            <span className="text-foreground">
              {showUsed
                ? gt`${{ label: window.label }}: ${{ used: displayed }}% used`
                : gt`${{ label: window.label }}: ${{ left }}% left`}
            </span>
            {accountLabel ? <span>{accountLabel}</span> : null}
            {runsOutText ? (
              <span
                className={cn(
                  tone === "error" ? "text-error-foreground" : "text-warning-foreground",
                )}
              >
                {runsOutText}
              </span>
            ) : null}
            {pace && timeLeft !== null ? (
              <span>
                <span className="block">{m(PACE_LABEL[pace])}</span>
                <span className="block">{gt`${{ timeLeft }}% of the window left`}</span>
              </span>
            ) : pace ? (
              <span>{m(PACE_LABEL[pace])}</span>
            ) : null}
            {resetText && window.resetsAt ? (
              <span>
                <span className="block">{resetText}</span>
                <span className="block">
                  {formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m)}
                </span>
              </span>
            ) : null}
            {pooledAccounts > 1 ? (
              <span>
                <T>
                  Across <Var>{pooledAccounts}</Var> accounts
                </T>
              </span>
            ) : null}
            {sources.length > 0 ? <span>{gt`From ${{ sources: sources.join(", ") }}`}</span> : null}
            <span>{gt`Open usage`}</span>
          </div>
        </TooltipPopup>
      </Tooltip>
    </div>
  );
}

function StatusRow({
  label,
  icon,
  value,
  description,
  tooltip,
  opensUsage = false,
}: {
  readonly label: string;
  readonly icon: ReactNode;
  readonly value: string;
  /** The tooltip's reason, which a screen reader announces after the row's name. */
  readonly description?: string | undefined;
  readonly tooltip: ReactNode;
  readonly opensUsage?: boolean;
}) {
  const gt = useGT();
  const descriptionId = useId();
  const ariaLabel = gt`${{ label }}: ${{ value }}`;
  const describedBy = description ? descriptionId : undefined;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ThreadDetailsControl
            part="row"
            className={cn(!opensUsage && "cursor-default")}
            render={
              opensUsage ? (
                <Link to="/usage" aria-label={ariaLabel} aria-describedby={describedBy} />
              ) : (
                <span tabIndex={0} aria-label={ariaLabel} aria-describedby={describedBy} />
              )
            }
          />
        }
      >
        {icon}
        <span className="min-w-0 truncate">{label}</span>
        <span className="ms-auto shrink-0 whitespace-nowrap text-muted-foreground tabular-nums">
          {value}
        </span>
        {description ? (
          <span id={descriptionId} hidden>
            {description}
          </span>
        ) : null}
      </TooltipTrigger>
      <TooltipPopup side="left" sideOffset={12}>
        <div className="flex flex-col gap-0.5 text-muted-foreground">
          {tooltip}
          {opensUsage ? <span>{gt`Open usage`}</span> : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}
