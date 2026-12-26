import { AuthProvidersManageScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshot,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  CHATGPT_USAGE_URL,
  type LimitPace,
  type LimitPoolMember,
  type LimitPoolWindow,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  usesChatGptSharing,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import {
  refreshUsageLimits,
  USAGE_LIMITS_REFRESH_INTERVAL_MS,
} from "@t3tools/client-runtime/state/usage";
import { useAtomValue } from "@effect/atom-react";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";
import { msg, part, plural, useGT, useLocale, useMessages } from "gt-react";
import { ChevronDownIcon, GaugeIcon, TimerResetIcon, TrendingUpIcon } from "lucide-react";
import {
  Fragment,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import {
  useUpdateEnvironmentSettings,
  useClientSettings,
  usePrimarySettings,
} from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironmentScope } from "../../state/session";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import {
  classifyContextRotation,
  parseEfficientContextLimitInput,
} from "../../lib/contextRotation";
import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { providerClients } from "../settings/providerDriverMeta";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { UsageAccessDialog } from "../usage/UsageAccessDialog";
import { AccountChip, accountInitials } from "../usage/UsageLimitsPooled";
import { readUsagePagePreferences, saveUsagePagePreferences } from "../usage/usagePagePreferences";
import { ChatGptUsageButton } from "../settings/ChatGptUsageButton";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_CHEVRON_CLASS } from "./threadDetailsPanelStyles";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  nextPoolReset,
  poolSources,
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
} from "./ThreadDetailsUsage.logic";

const LegacyCollapsedLimitGroups = Schema.Array(Schema.String);
const isLegacyCollapsed = Schema.is(LegacyCollapsedLimitGroups);
const CollapsedLimitGroups = Schema.Union([
  LegacyCollapsedLimitGroups,
  Schema.Record(Schema.String, Schema.Boolean),
]);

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

export type UsageTone = "error" | "warning" | null;

function limitTone(left: number, ahead: boolean): UsageTone {
  if (left <= 10) return "error";
  if (left <= 20 || ahead) return "warning";
  return null;
}

function openUsageLimits() {
  saveUsagePagePreferences({ ...readUsagePagePreferences(), metric: "limits" });
}

function resetTime(window: ServerProviderUsageWindow | LimitPoolWindow, now: number) {
  if ("members" in window) return nextPoolReset(window, now)?.at ?? Infinity;
  return window.resetsAt ? Date.parse(window.resetsAt) : Infinity;
}

export function ThreadStatusLimits({
  usage: { providerInstanceId, model, providers, sources },
  allowLocalCodex,
  onShow,
}: {
  usage: ThreadDetailsUsageInput;
  allowLocalCodex: boolean;
  onShow: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  if (!provider?.enabled) return null;
  const resolved =
    provider.usageLimits && !provider.usageLimits.needsUsageAccess
      ? resolveThreadDetailsLimits(providerInstanceId, model, providers, sources, now)
      : null;
  const slug =
    model && provider.driver === "antigravity"
      ? (provider.models.find((entry) => entry.aliases?.includes(model))?.slug ?? model)
      : model;
  const family =
    provider.driver === "antigravity" ? slug?.match(/^(gemini|claude|gpt)-/)?.[1] : undefined;
  const matches = (window: ServerProviderUsageWindow) =>
    (!family ||
      !/^(gemini|3p)-/.test(window.id) ||
      window.id.startsWith(family === "gemini" ? "gemini-" : "3p-")) &&
    (!window.modelIds || (slug !== null && window.modelIds.includes(slug))) &&
    (!window.providerIds ||
      (model !== null && window.providerIds.includes(model.split("/")[0] ?? ""))) &&
    (!window.resetsAt || Date.parse(window.resetsAt) > now);
  let windows: (ServerProviderUsageWindow | LimitPoolWindow)[] =
    resolved?.kind === "pool"
      ? resolved.windows.filter((window) =>
          window.members.every((member) => matches(member.window)),
        )
      : resolved && !limitsNotice(resolved.limits)
        ? resolved.limits.windows.filter(matches)
        : [];
  let sourceLabel: string | undefined;
  if (!windows.length && !provider.usageLimits?.needsUsageAccess) {
    const http = resolveThreadHttpQuotas(
      providerInstanceId,
      sources.filter((source) => !source.error),
    )
      .filter(({ window }) => matches(window))
      .sort((a, b) => resetTime(a.window, now) - resetTime(b.window, now))[0];
    if (http) {
      sourceLabel = http.accountLabel;
      windows = [http.window];
    } else if (
      allowLocalCodex &&
      provider.driver === "codex" &&
      usesChatGptSharing(provider) &&
      provider.auth.email &&
      !provider.auth.workspaceId
    ) {
      const cli = sources.find((source) => source.kind === "codexCli" && !source.error);
      const account = cli?.quotaAccounts?.length === 1 ? cli.quotaAccounts[0] : undefined;
      if (
        account &&
        (!account.providerInstanceId || account.providerInstanceId === providerInstanceId) &&
        account.id.toLowerCase() === provider.auth.email.toLowerCase()
      ) {
        sourceLabel = cli?.label;
        windows = account.windows.filter(matches);
      }
    }
  }
  windows.sort((a, b) => resetTime(a, now) - resetTime(b, now));
  return (
    <button
      type="button"
      data-thread-status-item="limits"
      aria-haspopup="dialog"
      onClick={onShow}
      className="ms-auto inline-flex max-w-[calc(100cqw-8rem)] shrink-0 overflow-hidden only:max-w-full @md/status-bar:max-w-[56cqw] @3xl/status-bar:max-w-[60cqw] @5xl/status-bar:max-w-[52cqw]"
    >
      <GaugeIcon aria-hidden />
      {windows.length === 0 ? (
        <span className="truncate">
          {provider.usageLimits?.needsUsageAccess
            ? gt`Allow usage access`
            : gt`${{ provider: provider.displayName ?? provider.driver }}: Limits unavailable`}
        </span>
      ) : (
        <>
          {sourceLabel ? <span className="max-w-24 shrink-0 truncate">{sourceLabel}</span> : null}
          {windows.slice(0, 2).map((window, index) => {
            const { displayed, tone, next } = limitReading(window, now, showUsed);
            const reset =
              "members" in window ? next?.at : window.resetsAt ? Date.parse(window.resetsAt) : null;
            return (
              <span
                key={`${window.kind}:${window.id}`}
                className={cn(
                  "min-w-0 items-center gap-1.5",
                  index === 0
                    ? "inline-flex"
                    : "ms-1 hidden border-s border-border ps-2 @3xl/status-bar:inline-flex",
                )}
              >
                <span className="max-w-24 truncate">{window.label}</span>
                <span className={cn("font-semibold", limitValueColor(tone))}>
                  {showUsed ? gt`${{ used: displayed }}% used` : gt`${{ left: displayed }}% left`}
                </span>
                {reset != null && reset > now ? (
                  <span className="inline-flex items-center gap-1 text-muted-foreground">
                    <TimerResetIcon aria-hidden />
                    <span className="sr-only">{gt`Resets in`}</span>
                    {formatDuration(reset - now, m)}
                  </span>
                ) : null}
              </span>
            );
          })}
        </>
      )}
    </button>
  );
}

export function ThreadDetailsUsage({
  environmentId,
  providerInstanceId,
  model,
  providers,
  sources,
  allowLocalCodex,
}: Omit<ThreadDetailsUsageInput, "contextWindow"> & {
  readonly environmentId: EnvironmentId;
  readonly allowLocalCodex: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const limitsRef = useRef<HTMLDivElement>(null);
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const resolved = resolveThreadDetailsLimits(providerInstanceId, model, providers, sources, now);
  const quotas = resolveThreadHttpQuotas(providerInstanceId, sources);

  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  const codex = provider?.driver === "codex" ? provider : undefined;
  const managed = codex?.enabled && usesChatGptSharing(codex);
  const showCli = managed && allowLocalCodex;
  const external =
    managed && codex.usageLimits?.externalUsage?.url === CHATGPT_USAGE_URL
      ? codex.usageLimits.externalUsage
      : null;
  const codexAccount = codex?.auth.email ?? codex?.displayName;
  const managedDescription = [codexAccount, codex?.usageLimits?.unavailable?.message]
    .filter(Boolean)
    .join(" · ");
  const [saved, setCollapsed] = useLocalStorage(
    `t3code:thread-details:collapsed-limits:${JSON.stringify([environmentId, providerInstanceId])}`,
    {},
    CollapsedLimitGroups,
  );
  if (!resolved && quotas.length === 0 && !showCli && !external) return null;

  const limits = resolved?.kind === "instance" ? resolved.limits : undefined;
  const notice = limits && limitsNotice(limits, m);
  const windows =
    resolved?.kind === "pool" ? resolved.windows : notice ? [] : (limits?.windows ?? []);
  const rows = [
    ...windows.map((window) => ({
      key: `${window.kind}:${window.id}`,
      window,
      accountLabel: undefined,
      driver: "members" in window ? window.members[0]?.account.driver : provider?.driver,
    })),
    ...quotas.map((quota) => ({ ...quota, driver: provider?.driver })),
  ];
  const groups = Object.entries(
    Arr.groupBy(rows, ({ driver, accountLabel }) => JSON.stringify([driver, accountLabel])),
  ).map(([key, group]) => {
    const limits = group.map(({ key, window }) => ({
      key,
      reading: limitReading(window, now, showUsed),
    }));
    // Only native Claude windows use seven_day to distinguish the general allowance.
    const { driver, accountLabel } = group[0];
    const weeklyLimits = limits.filter(
      ({ reading }) =>
        reading.window.kind === "weekly" &&
        (accountLabel !== undefined ||
          driver !== "claudeAgent" ||
          reading.window.id === "seven_day"),
    );
    return { key, group, limits, weeklyLimits };
  });
  function collapsedGroups(value: typeof saved) {
    if (!isLegacyCollapsed(value)) return value;
    // The old array implicitly marked every other visible group as open.
    return Object.fromEntries([
      ...groups.map(({ key }) => [key, false] as const),
      ...value.map((key) => [key, true] as const),
    ]);
  }
  const collapsed = collapsedGroups(saved);

  return (
    <ThreadDetailsSection
      headingId="thread-details-usage-heading"
      title={gt`Usage limits`}
      showHeading={false}
      data-thread-details-compact-rows={
        limits?.needsUsageAccess || rows.length === 0 ? true : undefined
      }
    >
      <div
        ref={limitsRef}
        className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 gap-y-1 text-xs"
      >
        {external ? (
          <div className="col-span-3 flex h-6 items-center justify-between gap-2 px-2.5">
            <SharedTooltipTrigger
              render={<span className="truncate text-muted-foreground" tabIndex={0} />}
              label={managedDescription}
              side="left"
            >
              {external.label}
            </SharedTooltipTrigger>
            <ChatGptUsageButton size="micro" aria-description={managedDescription} />
          </div>
        ) : null}
        {limits?.needsUsageAccess && providerInstanceId !== null ? (
          <UsageAccessRow
            environmentId={environmentId}
            instanceId={providerInstanceId}
            providers={providers}
          />
        ) : !external && notice && quotas.length === 0 ? (
          <UsageRow
            label={gt({ context: "usage limits row label" })`Limits`}
            fill={null}
            tone={null}
            value={gt`Unavailable`}
            description={[notice]}
            tooltip={<span className="text-foreground">{notice}</span>}
            opensUsage
          />
        ) : null}
        {groups.map(({ key, group, limits, weeklyLimits }) => {
          const { driver, accountLabel, window: first } = group[0];
          const pool = "members" in first ? first : null;
          const label =
            (driver === provider?.driver && !pool && provider?.displayName?.trim()) ||
            (driver ? (providerClients.get(driver)?.label ?? driver) : gt`Usage limits`);
          const count = pool?.columns.length ?? 1;
          const [weekly] = weeklyLimits;
          const summary = weekly ? [weekly] : limits.length > 3 ? limits.slice(0, 2) : limits;
          const overflow = (weekly ? weeklyLimits : limits).length - summary.length;
          return (
            <Collapsible
              key={key}
              open={!(collapsed[key] ?? Boolean(weekly))}
              onOpenChange={(open) =>
                setCollapsed((current) => ({ ...collapsedGroups(current), [key]: !open }))
              }
              className="col-span-3 min-w-0"
            >
              <CollapsibleTrigger render={<ThreadDetailsControl />} className="group/limits">
                {driver ? (
                  <ProviderInstanceIcon
                    driverKind={driver}
                    displayName={label}
                    iconClassName="size-4"
                  />
                ) : null}
                <span className="flex min-w-0 items-baseline gap-1.5">
                  <span className="truncate">{label}</span>
                  {weekly ? (
                    <span className="truncate text-xs font-normal text-muted-foreground group-aria-expanded/limits:hidden">
                      {weekly.reading.window.label}
                    </span>
                  ) : null}
                  {accountLabel ? (
                    <span className="truncate text-xs font-normal text-muted-foreground">
                      {accountLabel}
                    </span>
                  ) : count > 1 ? (
                    <span className="hidden truncate text-xs font-normal text-muted-foreground group-aria-expanded/limits:inline">
                      {m(
                        msg`${plural(
                          { count },
                          {
                            one: part`${{ count }} account`,
                            other: part`${{ count }} accounts`,
                          },
                        )}`,
                      )}
                    </span>
                  ) : null}
                </span>
                <span className="ms-auto flex shrink-0 items-center gap-2">
                  <span
                    className={cn(
                      "flex items-center text-xs tabular-nums group-aria-expanded/limits:hidden",
                      weekly ? "gap-1.5" : "gap-3",
                    )}
                  >
                    {summary.map(({ key, reading: { window, displayed, tone } }) => (
                      <span key={key} className={limitValueColor(tone)}>
                        {!weekly && <span className="sr-only">{window.label} </span>}
                        {displayed}%
                      </span>
                    ))}
                    {overflow > 0 ? (
                      <span className="text-muted-foreground">+{overflow}</span>
                    ) : null}
                  </span>
                  <span className="sr-only group-aria-expanded/limits:hidden">
                    {showUsed
                      ? gt({ context: "consumed usage" })`Used`
                      : gt({ context: "remaining usage" })`Left`}
                  </span>
                  <ChevronDownIcon
                    aria-hidden
                    className={cn(
                      THREAD_DETAILS_PANEL_CHEVRON_CLASS,
                      "-rotate-90 transition-transform group-aria-expanded/limits:rotate-0 motion-reduce:transition-none rtl:group-aria-[expanded=false]/limits:rotate-90",
                    )}
                  />
                </span>
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="mx-px flex flex-wrap gap-x-3 gap-y-1 px-2.5 pt-0.5">
                  {limits.flatMap(({ key, reading }) => {
                    const { weeklyMembers } = reading;
                    const props = {
                      anchor: limitsRef,
                      now,
                      showUsed,
                      accountLabel: accountLabel ?? (pool ? undefined : codexAccount),
                    };
                    if (!weeklyMembers) {
                      return <LimitRow key={key} {...props} reading={reading} />;
                    }
                    return weeklyMembers.map((member) => (
                      <LimitRow
                        key={JSON.stringify([key, member.account.key])}
                        {...props}
                        member={member}
                        reading={limitReading(member.window, now, showUsed)}
                      />
                    ));
                  })}
                </div>
              </CollapsiblePanel>
            </Collapsible>
          );
        })}
        {showCli ? (
          <CodexCliRows
            environmentId={environmentId}
            anchor={limitsRef}
            showUsed={showUsed}
            source={sources.find((source) => source.kind === "codexCli")}
            now={now}
          />
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}

export function useRefreshCodexCli(
  environmentId: EnvironmentId,
  source: UsageLimitSourceSnapshot | undefined,
  enabled: boolean,
) {
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const phase = useAtomValue(environmentPresentations.connectionPhaseAtom(environmentId));
  const refresh = useAtomCommand(serverEnvironment.refreshProviders, { reportFailure: false });
  const checkedAt = source?.checkedAt;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server probes the local CLI only on a limits refresh; the minute tick retries missing or stale readings while the card is open
  useEffect(() => {
    if (
      !enabled ||
      phase !== "connected" ||
      (checkedAt && Math.abs(now - Date.parse(checkedAt)) < USAGE_LIMITS_REFRESH_INTERVAL_MS)
    )
      return;
    void refreshUsageLimits(
      environmentId,
      () => refresh({ environmentId, input: { limitsOnly: true, fresh: false } }),
      true,
    );
  }, [enabled, environmentId, phase, checkedAt, now, refresh]);
}

function CodexCliRows({
  anchor,
  showUsed,
  environmentId,
  source,
  now,
}: {
  readonly anchor: RefObject<HTMLDivElement | null>;
  readonly showUsed: boolean;
  readonly environmentId: EnvironmentId;
  readonly source: UsageLimitSourceSnapshot | undefined;
  readonly now: number;
}) {
  useRefreshCodexCli(environmentId, source, true);
  if (!source || source.error) return null;
  return source.quotaAccounts?.map(
    (account) =>
      account.windows.length > 0 && (
        <Fragment key={account.id}>
          <div className="col-span-3 flex min-w-0 items-center gap-2 px-2.5 pt-1 text-2xs text-muted-foreground">
            <span className="shrink-0 font-medium">{source.label}</span>
            <span className="truncate">{account.label}</span>
          </div>
          {account.windows.map((window) => (
            <LimitRow
              key={window.id}
              anchor={anchor}
              showUsed={showUsed}
              reading={limitReading(window, now, showUsed)}
              now={now}
              accountLabel={`${source.label} · ${account.label}`}
            />
          ))}
        </Fragment>
      ),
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
      <div className="col-span-3 grid h-6 grid-cols-subgrid items-center px-2.5">
        <span className="text-muted-foreground">
          {gt({ context: "usage limits row label" })`Limits`}
        </span>
        <span className="col-span-2 text-end">
          {canAnswer ? (
            <Button size="micro" variant="outline" onClick={() => setOpen(true)}>
              {gt({ context: "allow reading an agent's usage limits" })`Set up`}
            </Button>
          ) : (
            <span className="text-muted-foreground">{gt`Unavailable`}</span>
          )}
        </span>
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

/** The thread's context window. The bar fills as context is used; the tick marks auto-compaction. */
export function ThreadDetailsContext({
  usage,
  environmentId,
}: {
  readonly usage: ContextWindowSnapshot;
  readonly environmentId: EnvironmentId;
}) {
  const maxTokens = usage.maxTokens != null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const used =
    maxTokens !== null && usage.usedPercentage !== null
      ? Math.round(Math.max(0, Math.min(100, usage.usedPercentage)))
      : null;
  const threshold = usage.autoCompactThreshold ?? null;
  const { inputTokens = null, cachedInputTokens = null, outputTokens = null } = usage;
  const tick =
    maxTokens !== null && threshold !== null && threshold > 0 && threshold < maxTokens
      ? (threshold / maxTokens) * 100
      : null;
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const usedTokens = formatContextWindowTokens(usage.usedTokens, locale);
  // NVDA splits browse mode lines at 100 characters, so the spoken details stay shorter than the tooltip.
  const description = [
    maxTokens !== null
      ? gt`${{ used: usedTokens }} of ${{ max: formatContextWindowTokens(maxTokens, locale) }} tokens`
      : null,
    inputTokens !== null
      ? gt`Input: ${{ tokens: formatContextWindowTokens(inputTokens, locale) }}`
      : null,
    inputTokens !== null && cachedInputTokens !== null && cachedInputTokens > 0
      ? gt({
          context: "input tokens read from the cache",
        })`Cached: ${{ tokens: formatContextWindowTokens(cachedInputTokens, locale) }}`
      : null,
    outputTokens !== null
      ? gt`Output: ${{ tokens: formatContextWindowTokens(outputTokens, locale) }}`
      : null,
    threshold !== null && threshold > 0
      ? gt({
          context: "token count at which the context is compacted automatically",
        })`Compacts at ${{ tokens: formatContextWindowTokens(threshold, locale) }}`
      : null,
  ].filter((detail) => detail !== null);
  return (
    <ThreadDetailsSection
      headingId="thread-details-context-heading"
      title={gt`Context window`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label={gt({ context: "context window row label" })`Context`}
          fill={used}
          tone={used === null ? null : used >= 90 ? "error" : used >= 80 ? "warning" : null}
          tick={tick}
          muted
          value={
            maxTokens !== null
              ? `${usedTokens} / ${formatContextWindowTokens(maxTokens, locale)}`
              : usedTokens
          }
          ariaValue={used !== null ? gt`${{ used }}% used` : gt`${{ usedTokens }} tokens used`}
          description={description}
          tooltip={
            <>
              <span className="text-foreground">
                {used !== null
                  ? gt`Context: ${{ used }}% used`
                  : gt`Context: ${{ usedTokens }} tokens used`}
              </span>
              {maxTokens !== null ? (
                <span className="text-muted-foreground">
                  {gt`${{ used: usage.usedTokens.toLocaleString(locale) }} of ${{ max: maxTokens.toLocaleString(locale) }} tokens`}
                </span>
              ) : null}
              {inputTokens !== null ? (
                <span className="text-muted-foreground">
                  {cachedInputTokens !== null && cachedInputTokens > 0
                    ? gt`Input: ${{ tokens: inputTokens.toLocaleString(locale) }}, ${{ cached: cachedInputTokens.toLocaleString(locale) }} cached`
                    : gt`Input: ${{ tokens: inputTokens.toLocaleString(locale) }}`}
                </span>
              ) : null}
              {outputTokens !== null ? (
                <span className="text-muted-foreground">
                  {gt`Output: ${{ tokens: outputTokens.toLocaleString(locale) }}`}
                </span>
              ) : null}
              {threshold !== null && threshold > 0 ? (
                <span className="text-muted-foreground">
                  {formatContextWindowCompactionMessage(threshold, m, locale)}
                </span>
              ) : null}
            </>
          }
        />
        <ThreadDetailsEfficientContextRow
          environmentId={environmentId}
          usedTokens={usage.usedTokens}
        />
      </div>
    </ThreadDetailsSection>
  );
}

/** Efficient context cutoff row directly below Context, with an inline editable token limit. */
function ThreadDetailsEfficientContextRow({
  usedTokens,
  environmentId,
}: {
  readonly usedTokens: number;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const locale = useLocale();
  const formattingLocale = useFormattingLocale();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const efficientLimit = config?.settings.efficientContextLimitTokens ?? null;
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const [saving, setSaving] = useState(false);
  const editable =
    canWrite &&
    config != null &&
    !saving &&
    !(
      config.managedPolicy &&
      isManagedSettingPath(config.managedPolicy, "efficientContextLimitTokens")
    );
  const [editing, setEditing] = useState(false);
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [invalid, setInvalid] = useState(false);
  const limitButtonRef = useRef<HTMLButtonElement>(null);
  const skipBlurCommitRef = useRef(false);

  const usedFormatted = formatContextWindowTokens(usedTokens, formattingLocale);
  const limitFormatted =
    efficientLimit !== null ? formatContextWindowTokens(efficientLimit, formattingLocale) : null;
  const fill =
    efficientLimit !== null && efficientLimit > 0
      ? Math.round(Math.max(0, Math.min(100, (usedTokens / efficientLimit) * 100)))
      : null;
  const level = classifyContextRotation(usedTokens, efficientLimit);
  const tone: UsageTone = level === "none" ? null : level;

  const beginEdit = () => {
    if (!editable) return;
    skipBlurCommitRef.current = false;
    setTooltipOpen(false);
    setDraft(
      efficientLimit !== null && efficientLimit % 1000 !== 0
        ? String(efficientLimit)
        : (limitFormatted ?? ""),
    );
    setInvalid(false);
    setEditing(true);
  };

  const cancelEdit = (restoreFocus: boolean) => {
    skipBlurCommitRef.current = true;
    setEditing(false);
    setInvalid(false);
    if (restoreFocus) {
      queueMicrotask(() => limitButtonRef.current?.focus());
    }
  };

  const commitEdit = (fromBlur: boolean) => {
    if (fromBlur && skipBlurCommitRef.current) {
      skipBlurCommitRef.current = false;
      return;
    }
    const parsed = parseEfficientContextLimitInput(draft);
    if (!parsed.ok) {
      if (fromBlur) {
        setEditing(false);
        setInvalid(false);
      } else {
        setInvalid(true);
      }
      return;
    }
    setEditing(false);
    setInvalid(false);
    if (editable && parsed.value !== efficientLimit) {
      skipBlurCommitRef.current = true;
      setSaving(true);
      updateSettings(
        { efficientContextLimitTokens: parsed.value },
        {
          onSaved: () => setSaving(false),
          onFailed: () => setSaving(false),
        },
      );
    }
    if (!fromBlur) {
      queueMicrotask(() => limitButtonRef.current?.focus());
    }
  };

  const tooltip = (
    <>
      <span className="text-foreground">
        {fill !== null && limitFormatted !== null
          ? gt`Efficient context: ${{ used: fill }}% of ${{ limit: limitFormatted }}`
          : gt`Efficient context: Off`}
      </span>
      {efficientLimit !== null ? (
        <span className="text-muted-foreground">
          {gt`${{ used: usedTokens.toLocaleString(locale) }} of ${{ max: efficientLimit.toLocaleString(locale) }} efficient context tokens`}
        </span>
      ) : null}
      <span className="text-muted-foreground">
        {editable
          ? gt`Edit this limit for all threads on this environment.`
          : gt`Efficient context limit`}
      </span>
    </>
  );

  return (
    <div
      className={cn(
        "col-span-3 grid h-6 grid-cols-subgrid items-center rounded-lg px-2.5 outline-none hover:bg-black/[0.035] dark:hover:bg-white/[0.08]",
        editable && !editing && "cursor-pointer",
      )}
      onMouseDown={(event) => {
        if (editable && !editing) {
          // Keep focus inside the popover until the inline input mounts and takes focus synchronously.
          event.preventDefault();
        }
      }}
      onClick={() => {
        if (!editing) beginEdit();
      }}
    >
      <Tooltip
        open={!editing && tooltipOpen}
        onOpenChange={(nextOpen) => setTooltipOpen(!editing && nextOpen)}
      >
        <TooltipTrigger
          render={
            <div
              className={cn(
                "grid grid-cols-subgrid items-center",
                fill !== null ? "col-span-2" : "col-span-1",
              )}
            />
          }
        >
          <span className="max-w-28 truncate text-muted-foreground">
            {gt({ context: "efficient context cutoff row label" })`Efficient`}
          </span>
          {fill !== null ? (
            <span className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20">
              {fill > 0 ? (
                <span
                  className={cn(
                    "absolute inset-y-0 left-0 rounded-full",
                    tone === "error"
                      ? "bg-error"
                      : tone === "warning"
                        ? "bg-warning"
                        : "bg-muted-foreground",
                  )}
                  style={{ width: `max(${fill}%, 6px)` }}
                />
              ) : null}
            </span>
          ) : null}
        </TooltipTrigger>
        <TooltipPopup side="left" sideOffset={16}>
          <div className="flex flex-col gap-0.5">{tooltip}</div>
        </TooltipPopup>
      </Tooltip>
      <span
        className={cn(
          "inline-flex items-center justify-end gap-0.5 text-end font-medium tabular-nums",
          fill === null && "col-span-2",
          tone === "error"
            ? "text-error-foreground"
            : tone === "warning"
              ? "text-warning-foreground"
              : fill === null
                ? "text-muted-foreground"
                : "text-foreground/80",
        )}
      >
        {editing ? (
          <input
            ref={(node) => {
              if (node && document.activeElement !== node) {
                node.focus();
                node.select();
              }
            }}
            data-inline-context-limit-input
            type="text"
            inputMode="text"
            value={draft}
            onClick={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.stopPropagation()}
            onChange={(event) => {
              setDraft(event.target.value);
              if (invalid) setInvalid(false);
            }}
            onBlur={() => commitEdit(true)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commitEdit(false);
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                cancelEdit(true);
              }
            }}
            placeholder={gt`Off`}
            aria-label={gt`Efficient context limit`}
            aria-invalid={invalid || undefined}
            className={cn(
              "h-5 w-16 rounded border bg-background px-1 text-end text-xs font-medium text-foreground tabular-nums outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
              invalid ? "border-error" : "border-border",
            )}
          />
        ) : (
          <>
            {limitFormatted !== null ? <span>{`${usedFormatted} / `}</span> : null}
            <button
              ref={limitButtonRef}
              type="button"
              disabled={!editable}
              aria-busy={saving}
              onClick={(event) => {
                event.stopPropagation();
                beginEdit();
              }}
              aria-label={
                limitFormatted !== null
                  ? gt`Edit efficient context limit (${{ limit: limitFormatted }})`
                  : gt`Set efficient context limit`
              }
              className="rounded px-0.5 decoration-muted-foreground/40 decoration-dotted underline-offset-2 outline-none hover:enabled:bg-black/[0.06] focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring enabled:cursor-pointer enabled:underline dark:hover:enabled:bg-white/[0.12]"
            >
              {config == null ? "…" : (limitFormatted ?? gt`Off`)}
            </button>
          </>
        )}
      </span>
    </div>
  );
}

function limitReading(
  window: ServerProviderUsageWindow | LimitPoolWindow,
  now: number,
  showUsed: boolean,
) {
  const pool = "members" in window ? window : null;
  const weeklyMembers =
    pool?.kind === "weekly" && pool.columns.length > 1
      ? pool.columns.filter((column) => column.window !== null)
      : null;
  let left = pool ? pool.remainingPercent : remainingPercent(window);
  if (weeklyMembers) {
    // The Usage page weights some plans by capacity. Here each reporting account counts once.
    const used = weeklyMembers.reduce((sum, member) => sum + member.window.usedPercent, 0);
    left = Math.round(100 - used / weeklyMembers.length);
  }
  const displayed = usageLimitDisplayPercent(left, showUsed);
  const pace = pool ? pool.pace : paceOf(window, now);
  const timeLeft = pool ? pool.paceRemainingPercent : paceRemainingPercent(window, now);
  const next = pool && nextPoolReset(pool, now);
  // A pooled limit can be ahead on average but refill before it runs out.
  const untilReset = pool ? next && paceRemainingPercent(next.member.window, now) : timeLeft;
  const ahead =
    pace === "ahead" && left > 0 && untilReset !== null && left < untilReset && untilReset < 100;
  const tone = limitTone(left, ahead);
  return { window, pool, weeklyMembers, left, displayed, pace, timeLeft, next, ahead, tone };
}

function limitValueColor(tone: UsageTone) {
  return tone === "error"
    ? "text-error-foreground"
    : tone === "warning"
      ? "text-warning-foreground"
      : "text-foreground";
}

function LimitRow({
  anchor,
  reading,
  member,
  now,
  accountLabel,
  showUsed,
}: {
  readonly anchor: RefObject<HTMLDivElement | null>;
  readonly reading: ReturnType<typeof limitReading>;
  readonly member?: LimitPoolMember;
  readonly now: number;
  readonly accountLabel: string | undefined;
  readonly showUsed: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const { window, pool, left, displayed, pace, timeLeft, next, ahead, tone } = reading;
  const accounts = pool?.members.length ?? 1;
  const from = member ? poolSources({ members: [member] }) : pool && poolSources(pool);
  const name = member?.account.displayName ?? member?.account.email;
  const chip = name?.includes("@") ? name : null;
  const identity = chip ? gt`Account ${{ initials: accountInitials(chip) }}` : name;
  const sourceLabels = from
    ? [...from.hubs, ...(from.signedIn ? [gt`Signed-in accounts`] : [])]
    : [];
  const tick = timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed);
  const resetsAt = "members" in window ? next?.member.window.resetsAt : window.resetsAt;
  const resetAt = resetsAt ? Date.parse(resetsAt) : Number.NaN;
  const reset =
    resetsAt && resetAt > now
      ? {
          duration: formatDuration(resetAt - now, m),
          time: formatUpcomingTimestamp(resetsAt, timestampFormat, now, undefined, m),
        }
      : null;
  const details = [
    identity || accountLabel || null,
    pace && timeLeft !== null
      ? `${m(PACE_LABEL[pace])} · ${gt`${{ timeLeft }}% of the window left`}`
      : null,
    reset
      ? accounts > 1 && next
        ? gt`+${{ percent: next.restoresPercent }}% in ${{ duration: reset.duration }} · ${{ time: reset.time }}`
        : gt`Resets in ${{ duration: reset.duration }} · ${{ time: reset.time }}`
      : null,
    sourceLabels.length > 0 ? gt`From ${{ sources: sourceLabels.join(", ") }}` : null,
  ].filter((detail) => detail !== null);
  const title = showUsed
    ? accounts > 1
      ? gt`${{ label: window.label }}: ${{ used: displayed }}% used across ${{ accounts }} accounts`
      : gt`${{ label: window.label }}: ${{ used: displayed }}% used`
    : accounts > 1
      ? gt`${{ label: window.label }}: ${{ left }}% left across ${{ accounts }} accounts`
      : gt`${{ label: window.label }}: ${{ left }}% left`;
  const ariaValue = showUsed ? gt`${{ used: displayed }}% used` : gt`${{ left }}% left`;
  const descriptionId = useId();
  const wide = member !== undefined || window.label.length > 9 || window.label.includes("·");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            to="/usage"
            onClick={openUsageLimits}
            aria-label={
              accounts > 1 ? title : gt`${{ label: window.label }}: ${{ value: ariaValue }}`
            }
            aria-describedby={details.length > 0 ? descriptionId : undefined}
            className={cn(
              "relative isolate flex min-h-8 min-w-[min(7rem,100%)] grow items-center justify-between gap-1 rounded-md px-2 py-1 text-foreground/80 outline-none hover:text-foreground hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:bg-black/[0.06] data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:active:bg-white/[0.12] dark:data-popup-open:bg-white/[0.08]",
              wide ? "basis-full" : "basis-[45%]",
            )}
          />
        }
      >
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0 -z-10 overflow-hidden rounded-[inherit] bg-foreground/[0.035] dark:bg-foreground/[0.055]"
        >
          <span
            className={cn(
              "absolute inset-y-0 start-0",
              tone === "error"
                ? "bg-error/15"
                : tone === "warning"
                  ? "bg-warning/15"
                  : "bg-foreground/10",
            )}
            style={{ width: `${displayed}%` }}
          />
          {tick !== null ? (
            <span
              className="absolute inset-y-0 w-px border-y-5 border-foreground/50"
              style={{ insetInlineStart: `clamp(3px, ${tick}%, calc(100% - 4px))` }}
            />
          ) : null}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 wrap-anywhere">
          {window.label}
          {chip ? (
            <AccountChip email={chip} />
          ) : name ? (
            <span className="truncate text-muted-foreground">{name}</span>
          ) : null}
        </span>
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-0.5 font-medium tabular-nums",
            limitValueColor(tone),
            tone && "light:brightness-85",
          )}
        >
          {ahead ? <TrendingUpIcon className="size-3" aria-hidden /> : null}
          {displayed}%
        </span>
        {details.length > 0 ? (
          <span id={descriptionId} hidden>
            {details.join(". ")}
          </span>
        ) : null}
      </TooltipTrigger>
      <TooltipPopup anchor={anchor} side="left" sideOffset={16} describesTrigger={false}>
        <div className="flex flex-col gap-0.5 text-muted-foreground">
          <span className="text-foreground">{title}</span>
          {details.map((detail) => (
            <span key={detail}>{detail}</span>
          ))}
          <span>{gt`Open usage`}</span>
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

/** One label, hairline, and value row; the whole row opens the details tooltip. With `opensUsage` it links to the usage page. */
export function UsageRow({
  label,
  fill,
  tone,
  tick = null,
  value,
  ariaValue = value,
  description = [],
  tooltip,
  muted = false,
  opensUsage = false,
}: {
  readonly label: string;
  /** Bar fill from 0 to 100. Null hides the bar. */
  readonly fill: number | null;
  readonly tone: UsageTone;
  /** A marker on the bar, from 0 to 100. */
  readonly tick?: number | null;
  readonly value: string;
  readonly ariaValue?: string;
  /** Tooltip details a screen reader announces after the row's name. */
  readonly description?: readonly string[];
  readonly tooltip: ReactNode;
  readonly muted?: boolean;
  readonly opensUsage?: boolean;
}) {
  const gt = useGT();
  const descriptionId = useId();
  const rowProps = {
    "aria-label": gt`${{ label }}: ${{ value: ariaValue }}`,
    "aria-describedby": description.length > 0 ? descriptionId : undefined,
    className: cn(
      "col-span-3 grid h-6 grid-cols-subgrid items-center rounded-lg px-2.5 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]",
      opensUsage
        ? "group cursor-pointer active:bg-black/[0.06] dark:active:bg-white/[0.12]"
        : "cursor-default",
    ),
  };
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          opensUsage ? (
            <Link to="/usage" onClick={openUsageLimits} {...rowProps} />
          ) : (
            // Without a role, NVDA browse mode ignores the label and reads the visible text.
            <div role="img" tabIndex={0} {...rowProps} />
          )
        }
      >
        <span className="max-w-28 truncate text-muted-foreground group-hover:text-foreground">
          {label}
        </span>
        {fill !== null ? (
          <span className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20 forced-colors:outline">
            {fill > 0 ? (
              <span
                className={cn(
                  "absolute inset-y-0 left-0 rounded-full",
                  "forced-colors:bg-[Highlight]",
                  tone === "error"
                    ? "bg-error"
                    : tone === "warning"
                      ? "bg-warning"
                      : muted
                        ? "bg-muted-foreground"
                        : "bg-foreground/80",
                )}
                style={{ width: `max(${fill}%, 6px)` }}
              />
            ) : null}
            {tick !== null ? (
              <span
                aria-hidden
                className="absolute -top-[3px] h-[9px] w-px -translate-x-1/2 bg-foreground/75"
                style={{ left: `clamp(0.5px, ${tick}%, calc(100% - 0.5px))` }}
              />
            ) : null}
          </span>
        ) : null}
        <span
          className={cn(
            // Text-only rows span the bar column so they never widen the shared value column.
            "text-end font-medium whitespace-nowrap tabular-nums",
            fill === null && "col-span-2",
            tone === "error"
              ? "text-error-foreground"
              : tone === "warning"
                ? "text-warning-foreground"
                : fill === null
                  ? "text-muted-foreground"
                  : "text-foreground/80",
          )}
        >
          {value}
        </span>
        {description.length > 0 ? (
          <span id={descriptionId} hidden>
            {description.join(". ")}
          </span>
        ) : null}
      </TooltipTrigger>
      {/* Rows sit 8px inside the card; clear its edge instead of overlapping it. */}
      <TooltipPopup side="left" sideOffset={16} describesTrigger={description.length === 0}>
        <div className="flex flex-col gap-0.5">
          {tooltip}
          {opensUsage ? <span className="text-muted-foreground">{gt`Open usage`}</span> : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}
