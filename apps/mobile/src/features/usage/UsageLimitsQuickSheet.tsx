import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentId, ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  paceRemainingPercent,
  remainingPercent,
  type LimitAccount,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  cursorUsageWindowDetails,
} from "@t3tools/shared/usageLimitsCopy";
import { AsyncResult } from "effect/reactivity";
import { msg, plural, part, T, useGT, useMessages, Var } from "gt-react-native";
import { type ReactNode, useEffect, useEffectEvent, useState } from "react";
import { Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProviderIcon } from "../../components/ProviderIcon";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SheetHeader } from "../../components/ui/SheetHeader";
import type { MessageResolver } from "../../i18n/messages";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { relativeTime } from "../../lib/time";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import {
  antigravityQuotaWindow,
  QUOTA_CLOCK_SKEW_MS,
  quotaReadingOutdated,
  quotaReserve,
  quotaResetExpired,
  quotaSourceRefreshFailed,
} from "./quotaPace";
import { refillLabel, resetLabels, useRefreshLimits } from "./UsageLimitsSection";
import {
  collectUsageLimitSections,
  orderUsageLimitSections,
  visibleHttpQuotaAccounts,
  visiblePoolWindows,
  type UsageLimitSection,
} from "./usageLimitsPreferences";
import {
  isUsageRecentlyUpdated,
  usageLimitsQuickSheetBottomPadding,
} from "./usageLimitsQuickSheetLogic";
import { usageLimitsSheetScrollProps, useUsageLimitsSheetFit } from "./usageLimitsQuickSheet.halo";
import { usageProviderKind, useQuotaColors } from "./usageProviders";

const PACE_LABEL = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
} as const;

/** A quick look at subscription limits over the chat; it refreshes every time it opens. */
export function UsageLimitsQuickSheet() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const sheetFit = useUsageLimitsSheetFit(insets);
  const limits = useRefreshLimits();
  const now = limits.now;

  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  const quotaSources = collectHttpQuotaSources(presentations);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const preferences = AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value
    : undefined;
  const hiddenWindows = new Set(preferences?.hiddenUsageLimitWindows ?? []);
  const allSections = collectUsageLimitSections(pools, quotaSources);
  const sections = orderUsageLimitSections(
    allSections,
    preferences?.usageLimitsProviderOrder,
  ).flatMap((section): UsageLimitSection[] => {
    if (section.kind === "pool") {
      const windows = visiblePoolWindows(section.driver, section.windows, hiddenWindows);
      return windows.length > 0 ? [{ ...section, windows }] : [];
    }
    const quotaAccounts = visibleHttpQuotaAccounts(section.source, hiddenWindows);
    return quotaAccounts.length > 0
      ? [{ ...section, source: { ...section.source, quotaAccounts } }]
      : [];
  });
  const [silentRefreshOnOpen] = useState(() => isUsageRecentlyUpdated(sections, Date.now()));
  const [opening, setOpening] = useState(true);
  const refreshOnOpen = useEffectEvent(() => {
    void limits.refresh().finally(() => setOpening(false));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opening the sheet asks every connected server for fresh limits, skipping the background refresh throttle
  useEffect(() => refreshOnOpen(), []);
  const refreshing = opening || limits.refreshing;
  const showRefreshingIndicator = refreshing && !silentRefreshOnOpen;
  const notices = collectLimitNotices(presentations, m);
  const externalLinks = collectExternalUsageLinks(presentations, m);
  const colors = useQuotaColors();
  const failed = (account: LimitAccount) => accountRefreshFailed(account, limits.failedIds);

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <NativeStackScreenOptions options={sheetFit.options} />
      <SheetHeader title={gt`Usage limits`} onClose={() => navigation.goBack()} />
      <ScreenContent>
        <ScreenScrollView
          className="flex-1 bg-sheet"
          // UIKit must inset content beneath the floating translucent iOS header.
          contentInsetAdjustmentBehavior="automatic"
          {...usageLimitsSheetScrollProps(Platform.OS)}
          showsVerticalScrollIndicator={false}
          onContentSizeChange={sheetFit.onContentSizeChange}
          contentContainerClassName="gap-3 px-4 pt-3"
          contentContainerStyle={{
            paddingBottom: usageLimitsQuickSheetBottomPadding(Platform.OS, insets.bottom),
          }}
        >
          <View>
            <View className="gap-3" style={showRefreshingIndicator ? { opacity: 0.5 } : undefined}>
              {sections.length === 0 && (externalLinks.length === 0 || allSections.length > 0) ? (
                <Text className="py-8 text-center text-sm text-foreground-muted">
                  {allSections.length > 0
                    ? gt`All limits are hidden. Turn rows back on in Customize on the full usage page.`
                    : showRefreshingIndicator
                      ? gt`Checking limits…`
                      : gt`No connected provider reports subscription limits.`}
                </Text>
              ) : null}
              {sections.map((section) =>
                section.kind === "http" ? (
                  <ProviderCard
                    key={section.key}
                    icon={section.isAntigravity ? "antigravity" : null}
                    title={section.source.label}
                    checkedAt={Date.parse(section.source.checkedAt)}
                    now={now}
                  >
                    {section.source.quotaAccounts?.flatMap((account) =>
                      account.windows.map((window) => (
                        <WindowRow
                          key={`${account.id}:${window.id}`}
                          window={antigravityQuotaWindow(window, section.isAntigravity)}
                          label={
                            account.label && account.label !== section.source.label
                              ? `${account.label} · ${window.label}`
                              : window.label
                          }
                          color={section.isAntigravity ? colors.antigravity : colors.codex}
                          checkedAt={section.source.checkedAt}
                          now={now}
                          failed={
                            Boolean(section.source.error) ||
                            quotaSourceRefreshFailed(
                              section.source.key,
                              section.source.id,
                              limits.failedIds,
                            )
                          }
                        />
                      )),
                    )}
                  </ProviderCard>
                ) : (
                  <ProviderCard
                    key={section.key}
                    icon={section.pool.driver}
                    title={providerClients.get(section.pool.driver)?.label ?? section.pool.driver}
                    checkedAt={Math.min(
                      ...section.windows.flatMap((window) =>
                        window.members.map(({ account }) => Date.parse(account.limits.checkedAt)),
                      ),
                    )}
                    now={now}
                  >
                    {section.windows.map((pool) => (
                      <PoolRows
                        key={`${pool.kind}:${pool.id}`}
                        pool={pool}
                        details={
                          section.pool.driver === "cursor"
                            ? cursorUsageWindowDetails(pool.id, section.pool, m)
                            : undefined
                        }
                        color={colors[usageProviderKind(section.pool.driver) ?? "codex"]}
                        now={now}
                        failed={failed}
                      />
                    ))}
                  </ProviderCard>
                ),
              )}
              {externalLinks.map((link) => (
                <Pressable
                  key={link.url}
                  accessibilityRole="link"
                  accessibilityHint={gt`Opens the provider's usage page`}
                  onPress={() => void tryOpenExternalUrl(link.url)}
                  className="gap-1 rounded-[20px] border-continuous bg-grouped-card px-4 py-3 active:opacity-70"
                >
                  <View className="flex-row items-center gap-2">
                    <Text
                      numberOfLines={1}
                      className="min-w-0 flex-1 text-sm font-t3-medium text-foreground"
                    >
                      {link.label}
                    </Text>
                    <Text className="text-xs font-t3-medium text-primary">
                      <T>Manage usage</T>
                    </Text>
                  </View>
                  {link.message ? (
                    <Text className="text-xs text-foreground-muted">{link.message}</Text>
                  ) : null}
                </Pressable>
              ))}
              {notices.length > 0 || (!refreshing && limits.failedLabels.length > 0) ? (
                <View
                  accessible
                  accessibilityRole="alert"
                  className="flex-row items-start gap-2 rounded-xl border border-warning-border bg-warning px-3 py-2.5"
                >
                  <SymbolView
                    name="exclamationmark.triangle"
                    size={14}
                    tintColorClassName="accent-warning-foreground"
                  />
                  <View className="min-w-0 flex-1 gap-0.5">
                    {notices.map((notice) => (
                      <Text key={notice} className="text-xs font-t3-medium text-warning-foreground">
                        {notice}
                      </Text>
                    ))}
                    {!refreshing && limits.failedLabels.length > 0 ? (
                      <Text className="text-xs font-t3-medium text-warning-foreground">
                        <T>
                          <Var>{limits.failedLabels.join(", ")}</Var> could not refresh limits.
                          Showing the last known values.
                        </T>
                      </Text>
                    ) : null}
                  </View>
                </View>
              ) : null}
            </View>
            {/* Floats over the dimmed cards so the sheet keeps its size and scroll position. */}
            {showRefreshingIndicator && sections.length > 0 ? (
              <View pointerEvents="none" className="absolute inset-x-0 top-2 items-center">
                <View
                  accessible
                  accessibilityLiveRegion="polite"
                  className="flex-row items-center gap-2 rounded-full bg-grouped-card px-3 py-1.5"
                >
                  <AppActivityIndicator size="small" />
                  <Text className="text-xs font-t3-medium text-foreground">{gt`Refreshing…`}</Text>
                </View>
              </View>
            ) : null}
          </View>
          <Pressable
            accessibilityRole="link"
            accessibilityLabel={gt`Full usage`}
            onPress={() =>
              navigation.dispatch(StackActions.replace("SettingsUsage", { tab: "limits" }))
            }
            className="min-h-11 flex-row items-center justify-center gap-1 active:opacity-60"
          >
            <Text className="text-sm font-t3-medium text-foreground-muted">{gt`Full usage`}</Text>
            <SymbolView
              name="chevron.right"
              size={11}
              tintColorClassName="accent-foreground-muted"
            />
          </Pressable>
        </ScreenScrollView>
      </ScreenContent>
    </View>
  );
}

function ProviderCard(props: {
  readonly icon: Parameters<typeof ProviderIcon>[0]["provider"] | null;
  readonly title: string;
  readonly checkedAt: number;
  readonly now: number;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const { checkedAt, now } = props;
  return (
    <View className="gap-3 rounded-[20px] border-continuous bg-grouped-card px-4 py-3">
      <View className="flex-row items-center gap-2">
        {props.icon ? <ProviderIcon provider={props.icon} size={16} /> : null}
        <Text numberOfLines={1} className="min-w-0 flex-1 text-sm font-t3-medium text-foreground">
          {props.title}
        </Text>
        {Number.isFinite(checkedAt) && checkedAt <= now + QUOTA_CLOCK_SKEW_MS ? (
          <Text className="text-xs text-foreground-tertiary">
            {gt`Updated ${{ time: relativeTime(new Date(checkedAt).toISOString(), now, m) }} ago`}
          </Text>
        ) : null}
      </View>
      {props.children}
    </View>
  );
}

function PoolRows(props: {
  readonly pool: LimitPoolWindow;
  readonly details: ReturnType<typeof cursorUsageWindowDetails>;
  readonly color: string;
  readonly now: number;
  readonly failed: (account: LimitAccount) => boolean;
}) {
  const { pool, now } = props;
  const m = useMessages();
  // Cursor's helper returns a null label when the window needs none.
  const label = props.details?.label === null ? "" : (props.details?.label ?? pool.label);
  const description = props.details?.description ? (
    <Text className="text-xs text-foreground-muted">{props.details.description}</Text>
  ) : null;
  const single = pool.columns.length === 1 ? pool.members[0] : undefined;
  if (single) {
    return (
      <View className="gap-1.5">
        <WindowRow
          window={single.window}
          label={label}
          color={normalizeProviderAccentColor(single.account.accentColor) ?? props.color}
          checkedAt={single.account.limits.checkedAt}
          now={now}
          failed={props.failed(single.account)}
          credits={single.account.limits.resetCredits?.availableCount ?? 0}
        />
        {description}
      </View>
    );
  }
  const timedMembers = pool.members.filter(
    ({ window }) => window.windowDurationMins !== undefined && window.resetsAt !== undefined,
  );
  // Same gate as the full page: pool pace only counts when every timed reading is fresh.
  const allFresh =
    timedMembers.length > 0 &&
    pool.members.every(
      ({ account, window }) =>
        !quotaReadingOutdated(window, account.limits.checkedAt, now, props.failed(account)),
    ) &&
    timedMembers.every(
      ({ account, window }) =>
        quotaReserve(window, account.limits.checkedAt, now, props.failed(account)) !== null,
    );
  const nextRefill = pool.resets.find((reset) => reset.at > now && reset.restoresPercent > 0);
  return (
    <View className="gap-2">
      <View className="flex-row items-baseline justify-between gap-3">
        <Text numberOfLines={1} className="min-w-0 shrink text-sm text-foreground">
          {label}
        </Text>
        <View className="flex-row items-baseline gap-2">
          {pool.pace && allFresh ? (
            <Text className="text-xs text-foreground-tertiary">{m(PACE_LABEL[pool.pace])}</Text>
          ) : null}
          <Text className="text-base font-t3-bold tabular-nums text-foreground">
            <T>
              <Var>{pool.remainingPercent}</Var>% left
            </T>
          </Text>
        </View>
      </View>
      {pool.members.map(({ account, window }) => (
        <WindowRow
          key={account.key}
          window={window}
          label={accountName(account, m)}
          color={normalizeProviderAccentColor(account.accentColor) ?? props.color}
          checkedAt={account.limits.checkedAt}
          now={now}
          failed={props.failed(account)}
          credits={account.limits.resetCredits?.availableCount ?? 0}
          nested
        />
      ))}
      {nextRefill ? (
        <Text className="text-xs tabular-nums text-foreground-muted">
          {refillLabel(nextRefill.member.window, now, nextRefill.restoresPercent, m)}
        </Text>
      ) : null}
      {description}
    </View>
  );
}

/** One limit window on two lines: label and percent over a bar with the even-pace tick, then reset and pace. */
function WindowRow(props: {
  readonly window: ServerProviderUsageWindow;
  readonly label: string;
  readonly color: string;
  readonly checkedAt: string;
  readonly now: number;
  readonly failed: boolean;
  readonly credits?: number;
  readonly nested?: boolean;
}) {
  const { window, checkedAt, now, failed } = props;
  const gt = useGT();
  const m = useMessages();
  const [width, setWidth] = useState(0);
  const remaining = remainingPercent(window);
  const reserve = quotaReserve(window, checkedAt, now, failed);
  const evenPace = reserve === null ? null : paceRemainingPercent(window, now);
  const outdated = quotaReadingOutdated(window, checkedAt, now, failed);
  const resetLabel = quotaResetExpired(window, now) ? null : resetLabels(window, now, m);
  const reset = resetLabel?.compact;
  const fill = remaining <= 10 ? "#e05757" : remaining <= 30 ? "#d68d31" : props.color;
  const credits = props.credits ?? 0;
  const extras = [
    reserve === null
      ? null
      : reserve > 0
        ? gt`${{ percent: reserve }}% in reserve`
        : reserve < 0
          ? gt`${{ percent: Math.abs(reserve) }}% deficit`
          : gt`On pace`,
    credits > 0
      ? gt`${plural(
          { count: credits },
          {
            one: part`${{ count: credits }} reset credit`,
            other: part`${{ count: credits }} reset credits`,
          },
        )}`
      : null,
  ].filter((detail): detail is string => Boolean(detail));
  const details = reset ? [reset, ...extras] : extras;

  return (
    <View
      accessible
      accessibilityLabel={[
        props.label,
        gt`${{ remaining }}% left`,
        resetLabel?.full,
        ...extras,
        ...(outdated ? [gt`Outdated`] : []),
      ]
        .filter(Boolean)
        .join(", ")}
      className={props.nested ? "gap-1.5 pl-3" : "gap-1.5"}
    >
      <View className="flex-row items-baseline justify-between gap-3">
        <Text
          numberOfLines={1}
          className={
            props.nested
              ? "min-w-0 shrink text-xs text-foreground-muted"
              : "min-w-0 shrink text-sm text-foreground"
          }
        >
          {props.label}
        </Text>
        <Text
          className={
            props.nested
              ? "text-sm font-t3-medium tabular-nums"
              : "text-base font-t3-bold tabular-nums"
          }
          style={{ color: fill }}
        >
          <T>
            <Var>{remaining}</Var>% left
          </T>
        </Text>
      </View>
      <View
        className="h-1.5 overflow-hidden rounded-full bg-subtle-strong"
        onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      >
        <View
          className="h-full rounded-full"
          style={{ width: `${remaining}%`, backgroundColor: fill }}
        />
        {evenPace !== null && width > 0 ? (
          <View
            className="absolute top-0 bottom-0 w-0.5 bg-foreground"
            style={{ left: Math.max(0, Math.min(width - 2, (width * evenPace) / 100)) }}
          />
        ) : null}
      </View>
      {details.length > 0 || outdated ? (
        <View className="flex-row flex-wrap items-center gap-x-1.5">
          {reset ? (
            <SymbolView
              name="arrow.clockwise"
              size={10}
              tintColorClassName="accent-foreground-muted"
            />
          ) : null}
          <Text className="text-xs tabular-nums text-foreground-muted">{details.join(" · ")}</Text>
          {outdated ? (
            <Text className="text-xs font-t3-medium text-warning-foreground">{gt`Outdated`}</Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

// Initials rather than the full address, like the full page, so a shared screen doesn't show it.
function accountName(account: LimitAccount, resolve: MessageResolver) {
  if (account.displayName) return account.displayName;
  if (!account.email) return providerClients.get(account.driver)?.label ?? account.driver;
  const [local = "", domain = ""] = account.email.split("@");
  return (
    `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase() ||
    resolve(msg({ context: "fallback account name" })`Account`)
  );
}

function accountRefreshFailed(
  account: LimitAccount,
  failedEnvironmentIds: ReadonlySet<EnvironmentId>,
): boolean {
  return (
    account.limits.unavailable?.reason === "probeFailed" ||
    account.environments.some(({ environmentId }) => failedEnvironmentIds.has(environmentId)) ||
    (account.sourceEnvironmentIds?.some((environmentId) =>
      failedEnvironmentIds.has(environmentId),
    ) ??
      false)
  );
}
