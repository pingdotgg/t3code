import { useUiTranslation } from "../../lib/useUiTranslation";
import { usageLimitsShowUsedAtom } from "../../state/preferences";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId } from "@t3tools/contracts";
import { deriveProviderDriverOrder } from "@t3tools/shared/providerOrder";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  paceRemainingPercent,
  remainingPercent,
  summarizeLimitNotice,
  usageLimitDisplayPercent,
  type LimitAccount,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  cursorUsageWindowDetails,
} from "@t3tools/shared/usageLimitsCopy";
import { msg, T, useGT, useMessages, Var, plural, part } from "gt-react-native";
import { type ReactNode, use, useId, useState } from "react";
import { Platform, Pressable, View } from "react-native";
import { useNowMinuteMs } from "../../lib/clock";
import { ANDROID_SHAPE } from "../../lib/designTokens";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { ROW_MIN_HEIGHT as ANDROID_ROW_MIN_HEIGHT } from "../../components/ui/listMetrics.android";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { Defs, Path, Pattern, Rect, Svg } from "react-native-svg";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ProviderIcon } from "../../components/ProviderIcon";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import type { MessageResolver } from "../../i18n/messages";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { environmentPresentations } from "../../state/presentation";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { useAtomValueWhileVisible } from "../home/home-route-visibility";
import { refillLabel, ResetCredits, resetLabels } from "./UsageLimitsSection";
import { usageProviderKind, useProviderColors } from "./usageProviders";
import { UsageHttpQuotaSource } from "./UsageHttpQuotaSource";

const PACE_LABEL = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
} as const;

const SEGMENT_GAP = 3.5;

function accountName(account: LimitAccount, resolve: MessageResolver) {
  if (account.displayName) return account.displayName;
  if (!account.email) return providerClients.get(account.driver)?.label ?? account.driver;
  return (
    emailInitials(account.email) || resolve(msg({ context: "fallback account name" })`Account`)
  );
}

function emailInitials(email: string) {
  const [local = "", domain = ""] = email.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase();
}

function accountHue(email: string) {
  let hash = 0;
  for (let index = 0; index < email.length; index += 1) {
    hash = (hash * 31 + email.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

// Same hashed hue as the web account chip, so an account keeps its color across clients.
function AccountChip({ email }: { readonly email: string }) {
  const hue = accountHue(email);
  return (
    <View
      className="size-5 items-center justify-center rounded-full"
      style={{ backgroundColor: `hsl(${hue}, 45%, 82%)` }}
    >
      <Text className="text-[9px] font-t3-bold" style={{ color: `hsl(${hue}, 45%, 28%)` }}>
        {emailInitials(email)}
      </Text>
    </View>
  );
}

// Same gap-and-tick as the Limits rows: two clipped copies of the segment leave a see-through gap.
function PaceGap({
  timeLeft,
  children,
}: {
  readonly timeLeft: number | null;
  readonly children: ReactNode;
}) {
  const [width, setWidth] = useState(0);
  const tickX =
    timeLeft === null || width < 6
      ? null
      : Math.min(Math.max((width * timeLeft) / 100, 3), width - 3);
  return (
    <View
      pointerEvents="none"
      className="absolute inset-0"
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      {tickX === null
        ? children
        : (
            [
              [0, tickX - 3],
              [tickX + 3, width],
            ] as const
          ).map(([start, end]) => (
            <View
              key={start}
              className="absolute top-0 bottom-0 overflow-hidden"
              style={{ left: start, width: end - start }}
            >
              <View className="absolute top-0 bottom-0" style={{ left: -start, width }}>
                {children}
              </View>
            </View>
          ))}
      {tickX !== null ? (
        <View
          className="absolute top-0.5 bottom-0.5 w-0.5 rounded-full bg-foreground"
          style={{ left: tickX - 1 }}
        />
      ) : null}
    </View>
  );
}

function AccountSegment({
  remaining,
  color,
  refillPercent,
  solid = false,
}: {
  readonly remaining: number;
  readonly color: string;
  readonly refillPercent: number;
  readonly solid?: boolean;
}) {
  const showUsed = useAtomValue(usageLimitsShowUsedAtom) === true;
  const patternId = useId().replace(/:/g, "");
  const [size, setSize] = useState({ width: 0, height: 0 });
  return (
    <View
      pointerEvents="none"
      className="absolute inset-0"
      onLayout={(event) => {
        const { width, height } = event.nativeEvent.layout;
        setSize((previous) =>
          previous.width === width && previous.height === height ? previous : { width, height },
        );
      }}
    >
      {size.width > 0 && size.height > 0 ? (
        // Numeric canvas dimensions clear Android SVG geometry cached before a segment resized.
        <Svg width={size.width} height={size.height} accessible={false}>
          <Defs>
            <Pattern id={patternId} width={6} height={6} patternUnits="userSpaceOnUse">
              <Path d="M-1 1L1 -1M0 6L6 0M5 7L7 5" stroke={color} strokeWidth={1} opacity={0.22} />
            </Pattern>
          </Defs>
          <Rect
            width={`${usageLimitDisplayPercent(remaining, showUsed)}%`}
            height="100%"
            fill={color}
            opacity={solid ? 0.85 : 0.35}
          />
          {refillPercent > 0 ? (
            <Rect
              x={`${showUsed ? Math.max(0, 100 - remaining - refillPercent) : 100 - Math.min(100 - remaining, refillPercent)}%`}
              width={`${Math.min(100 - remaining, refillPercent)}%`}
              height="100%"
              fill={`url(#${patternId})`}
            />
          ) : null}
        </Svg>
      ) : null}
    </View>
  );
}

function PoolWindowRow({
  pool,
  color,
  now,
  environmentIds,
  label,
  heading,
  accountLabel,
  description,
  wide,
}: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
  readonly environmentIds: readonly string[] | null;
  readonly label?: string | null;
  readonly heading?: ReactNode;
  readonly accountLabel: string;
  readonly description?: string;
  readonly wide: boolean;
}) {
  const showUsed = useAtomValue(usageLimitsShowUsedAtom) === true;
  const navigation = useNavigation();
  const t = useUiTranslation();
  const gt = useGT();
  const m = useMessages();
  const [barWidth, setBarWidth] = useState(0);
  // Each segment needs room for its account, percent and reset to label itself. Inline labels
  // replace the account rows only once a segment fits the 150dp reset chip.
  const columns = Math.max(pool.columns.length, 1);
  const segmentWidth = (barWidth - SEGMENT_GAP * (columns - 1)) / columns;
  const inlineLabels = wide && segmentWidth >= 150;
  const inlineName = wide && segmentWidth >= 220;
  const Segment = inlineLabels ? Pressable : View;
  const nextRefill = pool.resets.find((reset) => reset.at > now && reset.restoresPercent > 0);
  const openAccount = (account: LimitAccount) =>
    navigation.navigate("SettingsUsageAccount", {
      accountKey: account.key,
      windowId: pool.id,
      windowKind: pool.kind,
      environmentIds,
    });
  const single = pool.columns.length === 1 ? pool.members[0] : undefined;
  const refill = nextRefill
    ? refillLabel(nextRefill.member.window, now, nextRefill.restoresPercent, m)
    : null;
  const reset = refill ?? (single && resetLabels(single.window, now, m)?.full);
  const timeLeft = single ? paceRemainingPercent(single.window, now) : null;
  const quotaLabel = showUsed
    ? gt`${{ used: usageLimitDisplayPercent(pool.remainingPercent, true) }}% used`
    : gt`${{ remaining: pool.remainingPercent }}% left`;
  const summary = (
    <View className="gap-1.5">
      <View className="flex-row items-center gap-2">
        {heading ??
          (label !== null ? (
            <Text className="min-w-0 flex-1 text-base font-t3-medium text-foreground">
              {label ?? t(pool.label)}
            </Text>
          ) : null)}
        <Text className="text-base font-t3-medium tabular-nums text-foreground">{quotaLabel}</Text>
        {single ? (
          <SymbolView
            name="chevron.right"
            size={12}
            tintColorClassName="accent-foreground-tertiary"
          />
        ) : null}
      </View>
      {description ? <Text className="text-sm text-foreground-muted">{description}</Text> : null}
      {single ? (
        <View className="h-2.5">
          <PaceGap
            timeLeft={timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed)}
          >
            <View className="absolute inset-0 overflow-hidden rounded-full bg-subtle">
              <AccountSegment
                remaining={pool.remainingPercent}
                color={normalizeProviderAccentColor(single.account.accentColor) ?? color}
                refillPercent={single.window.resetsAt ? single.refillPercent : 0}
                solid
              />
            </View>
          </PaceGap>
        </View>
      ) : null}
      {reset || pool.pace ? (
        <View className="flex-row flex-wrap items-center justify-between gap-x-2 gap-y-1">
          {reset ? (
            <Text className="text-sm tabular-nums text-foreground-muted">{reset}</Text>
          ) : null}
          {pool.pace ? (
            <Text className="text-sm text-foreground-muted">{m(PACE_LABEL[pool.pace])}</Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
  if (single) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[
          accountLabel,
          label === null ? null : (label ?? t(pool.label)),
          description,
          quotaLabel,
          timeLeft === null ? null : gt`${{ timeLeft }}% of the window left`,
          reset,
          pool.pace && m(PACE_LABEL[pool.pace]),
        ]
          .filter(Boolean)
          .join(", ")}
        accessibilityHint={gt`Show account details`}
        onPress={() => openAccount(single.account)}
        className="min-h-[48px] justify-center active:opacity-60"
      >
        {summary}
      </Pressable>
    );
  }
  const bar = (
    <View
      className="flex-row"
      style={{ columnGap: SEGMENT_GAP }}
      onLayout={(event) => setBarWidth(event.nativeEvent.layout.width)}
    >
      {pool.columns.map((member, index) => {
        if (!member.window)
          return (
            <View
              key={member.account.key}
              className={inlineLabels ? "h-[48px] min-w-0 flex-1" : "h-7 min-w-0 flex-1"}
            />
          );
        const { account, window } = member;
        const remaining = remainingPercent(window);
        const used = usageLimitDisplayPercent(remaining, true);
        const timeLeft = paceRemainingPercent(window, now);
        const credits = account.limits.resetCredits?.availableCount ?? 0;
        const resetsIn = resetLabels(window, now, m)?.compact;
        return (
          <Segment
            key={account.key}
            accessibilityRole={inlineLabels ? "button" : undefined}
            accessibilityLabel={
              !inlineLabels
                ? undefined
                : showUsed
                  ? timeLeft === null
                    ? gt`Segment ${{ index: index + 1 }}, ${{ account: accountName(account, m) }}, ${{ used }}% used`
                    : gt`Segment ${{ index: index + 1 }}, ${{ account: accountName(account, m) }}, ${{ used }}% used, ${{ timeLeft }}% of the window left`
                  : timeLeft === null
                    ? gt`Segment ${{ index: index + 1 }}, ${{ account: accountName(account, m) }}, ${{ remaining }}% left`
                    : gt`Segment ${{ index: index + 1 }}, ${{ account: accountName(account, m) }}, ${{ remaining }}% left, ${{ timeLeft }}% of the window left`
            }
            accessibilityHint={inlineLabels ? gt`Show account details` : undefined}
            accessibilityElementsHidden={!inlineLabels}
            importantForAccessibility={inlineLabels ? "auto" : "no-hide-descendants"}
            onPress={inlineLabels ? () => openAccount(account) : undefined}
            className={
              inlineLabels ? "h-[48px] min-w-0 flex-1 rounded-md" : "h-7 min-w-0 flex-1 rounded-md"
            }
          >
            <PaceGap
              timeLeft={timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed)}
            >
              <View className="absolute inset-0 rounded-md bg-subtle" />
              <View className="absolute inset-0 overflow-hidden rounded-md">
                <AccountSegment
                  remaining={remainingPercent(window)}
                  color={normalizeProviderAccentColor(account.accentColor) ?? color}
                  refillPercent={window.resetsAt ? member.refillPercent : 0}
                />
              </View>
            </PaceGap>
            {inlineLabels ? (
              <View
                pointerEvents="none"
                className="absolute inset-0 flex-row items-center justify-between gap-2 overflow-hidden rounded-md px-2"
              >
                <View className="min-w-0 shrink flex-row items-center gap-1.5">
                  {account.email ? <AccountChip email={account.email} /> : null}
                  {account.email && !(account.displayName && inlineName) ? null : (
                    <Text
                      numberOfLines={1}
                      className="min-w-0 shrink text-xs font-t3-medium text-foreground"
                    >
                      {accountName(account, m)}
                    </Text>
                  )}
                  <Text className="text-sm font-t3-bold tabular-nums text-foreground">
                    {usageLimitDisplayPercent(remainingPercent(window), showUsed)}%
                  </Text>
                </View>
                {resetsIn || credits ? (
                  <View className="shrink-0 flex-row items-center gap-1 rounded bg-grouped-card/85 px-1.5 py-0.5">
                    {resetsIn ? (
                      <>
                        <SymbolView
                          name="arrow.clockwise"
                          size={11}
                          tintColorClassName="accent-foreground-muted"
                        />
                        <Text className="text-xs tabular-nums text-foreground-muted">
                          {resetsIn}
                        </Text>
                      </>
                    ) : null}
                    {credits ? (
                      <>
                        <SymbolView name="ticket" size={12} tintColorClassName="accent-icon" />
                        <Text className="text-xs font-t3-medium tabular-nums text-foreground">
                          {credits}
                        </Text>
                      </>
                    ) : null}
                  </View>
                ) : null}
              </View>
            ) : (
              <View
                pointerEvents="none"
                className="absolute inset-0 items-center justify-center overflow-hidden rounded-md"
              >
                <Text
                  numberOfLines={1}
                  className="max-w-full shrink text-xs font-t3-medium tabular-nums text-foreground"
                >
                  {index + 1}
                </Text>
              </View>
            )}
          </Segment>
        );
      })}
    </View>
  );
  const legend = (
    <View>
      {pool.columns.map(({ account, window }, index) => {
        if (!window) return null;
        const segmentColor = normalizeProviderAccentColor(account.accentColor) ?? color;
        const remaining = remainingPercent(window);
        const used = usageLimitDisplayPercent(remaining, true);
        const credits = account.limits.resetCredits?.availableCount ?? 0;
        const reset = resetLabels(window, now, m);
        const resetsIn = reset?.full;
        const timeLeft = paceRemainingPercent(window, now);
        const windowLeft =
          timeLeft === null ? null : t(", {percent}% of the window left", { percent: timeLeft });
        const accountLabel = showUsed
          ? resetsIn && credits
            ? gt`Segment ${{ index: index + 1 }}, ${{ account: accountName(account, m) }}, ${{ used }}% used, ${{ resetsIn }}, ${plural(
                { credits },
                {
                  one: part`${{ credits }} reset credit banked`,
                  other: part`${{ credits }} reset credits banked`,
                },
              )}`
            : resetsIn
              ? gt`Segment ${{ index: index + 1 }}, ${{ account: accountName(account, m) }}, ${{ used }}% used, ${{ resetsIn }}`
              : credits
                ? gt`Segment ${{ index: index + 1 }}, ${{ account: accountName(account, m) }}, ${{ used }}% used, ${plural(
                    { credits },
                    {
                      one: part`${{ credits }} reset credit banked`,
                      other: part`${{ credits }} reset credits banked`,
                    },
                  )}`
                : gt`Segment ${{ index: index + 1 }}, ${{ account: accountName(account, m) }}, ${{ used }}% used`
          : resetsIn && credits
            ? gt`Segment ${{ index: index + 1 }}, ${{ account: accountName(account, m) }}, ${{ remaining }}% left, ${{ resetsIn }}, ${plural(
                { credits },
                {
                  one: part`${{ credits }} reset credit banked`,
                  other: part`${{ credits }} reset credits banked`,
                },
              )}`
            : resetsIn
              ? gt`Segment ${{ index: index + 1 }}, ${{ account: accountName(account, m) }}, ${{ remaining }}% left, ${{ resetsIn }}`
              : credits
                ? gt`Segment ${{ index: index + 1 }}, ${{ account: accountName(account, m) }}, ${{ remaining }}% left, ${plural(
                    { credits },
                    {
                      one: part`${{ credits }} reset credit banked`,
                      other: part`${{ credits }} reset credits banked`,
                    },
                  )}`
                : gt`Segment ${{ index: index + 1 }}, ${{ account: accountName(account, m) }}, ${{ remaining }}% left`;
        return (
          <Pressable
            key={account.key}
            accessibilityRole="button"
            accessibilityLabel={windowLeft === null ? accountLabel : `${accountLabel}${windowLeft}`}
            accessibilityHint={gt`Show account details`}
            onPress={() => openAccount(account)}
            className="min-h-[48px] flex-row items-center gap-2 py-1 active:opacity-60"
          >
            <View className="relative size-5 shrink-0 items-center justify-center overflow-hidden rounded-md bg-subtle-strong">
              <View
                pointerEvents="none"
                className="absolute inset-0"
                style={{ backgroundColor: segmentColor, opacity: 0.35 }}
              />
              <Text className="text-xs font-t3-medium tabular-nums text-foreground">
                {index + 1}
              </Text>
            </View>
            <Text
              numberOfLines={1}
              className="min-w-0 flex-1 text-sm font-t3-medium text-foreground"
            >
              {accountName(account, m)}
            </Text>
            <View className="min-w-0 shrink items-end gap-0.5">
              <Text className="text-sm font-t3-medium tabular-nums text-foreground">
                {usageLimitDisplayPercent(remaining, showUsed)}%
              </Text>
              {resetsIn || credits ? (
                <View className="flex-row flex-wrap justify-end gap-x-2 gap-y-0.5">
                  {resetsIn ? (
                    <View className="flex-row items-center gap-1">
                      <SymbolView
                        name="arrow.clockwise"
                        size={12}
                        tintColorClassName="accent-foreground-muted"
                      />
                      <Text className="text-xs tabular-nums text-foreground-muted">
                        {reset?.compact}
                      </Text>
                    </View>
                  ) : null}
                  {credits ? (
                    <View className="flex-row items-center gap-1">
                      <SymbolView name="ticket" size={13} tintColorClassName="accent-icon" />
                      <Text className="text-xs font-t3-medium tabular-nums text-foreground">
                        {credits}
                      </Text>
                    </View>
                  ) : null}
                </View>
              ) : null}
            </View>
            <SymbolView
              name="chevron.right"
              size={12}
              tintColorClassName="accent-foreground-tertiary"
            />
          </Pressable>
        );
      })}
    </View>
  );
  if (wide) {
    return (
      <View className="flex-row items-center gap-6">
        <View className="w-44 gap-1">{summary}</View>
        <View className="min-w-0 flex-1 gap-1">
          {bar}
          {inlineLabels ? null : legend}
        </View>
      </View>
    );
  }
  return (
    <View className="gap-2">
      {summary}
      {bar}
      {inlineLabels ? null : legend}
    </View>
  );
}

export function UsageLimitsSection({
  now,
  failedLabels,
  selectedEnvironmentIds,
  wide = false,
}: {
  readonly now: number;
  readonly failedLabels: readonly string[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly wide?: boolean;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const navigation = useNavigation();
  const showUsed = useAtomValue(usageLimitsShowUsedAtom) === true;
  const presentations = useAtomValueWhileVisible(
    environmentPresentations.presentationsWithProvidersAtom,
    use(NativeWorkspaceTabActivityContext)?.active ?? true,
  );
  const selected =
    selectedEnvironmentIds === null
      ? presentations
      : new Map([...presentations].filter(([id]) => selectedEnvironmentIds.has(id)));
  const rawPools = collectLimitPools(collectLimitAccounts(selected), now);
  // Hermes lacks toSorted.
  const driverOrder = deriveProviderDriverOrder(
    [...selected.values()]
      .sort((left, right) => {
        const leftPrimary = left.entry.target._tag === "PrimaryConnectionTarget";
        const rightPrimary = right.entry.target._tag === "PrimaryConnectionTarget";
        if (leftPrimary === rightPrimary) return 0;
        return leftPrimary ? -1 : 1;
      })
      .map((presentation) => ({
        providerInstanceOrder: presentation.serverConfig?.settings?.providerInstanceOrder,
        providers: presentation.serverConfig?.providers,
        providerInstances: presentation.serverConfig?.settings?.providerInstances,
      })),
  );
  const rankByDriver = new Map(driverOrder.map((driver, index) => [driver, index]));
  // Hermes lacks toSorted.
  const pools = [...rawPools].sort((left, right) => {
    const leftRank = rankByDriver.get(left.driver);
    const rightRank = rankByDriver.get(right.driver);
    if (leftRank === undefined && rightRank === undefined) return 0;
    if (leftRank === undefined) return 1;
    if (rightRank === undefined) return -1;
    return leftRank - rightRank;
  });
  const quotaSources = collectHttpQuotaSources(selected);
  const m = useMessages();
  const notices = collectLimitNotices(selected, m);
  const externalLinks = collectExternalUsageLinks(selected, m);
  const colors = useProviderColors();
  return (
    <View className="gap-4">
      <MobileLimitNoticesCard notices={notices} failedLabels={failedLabels} />
      {pools.length === 0 &&
      notices.length === 0 &&
      failedLabels.length === 0 &&
      externalLinks.length === 0 &&
      quotaSources.length === 0 ? (
        <Text className="py-12 text-center text-base text-foreground-muted">
          {selected.size === 0
            ? presentations.size === 0
              ? gt`Connect an environment to see limits.`
              : t("Select an environment to see limits.")
            : t("No provider on the selected environments reports subscription limits.")}
        </Text>
      ) : null}
      {quotaSources.map((source) => (
        <UsageHttpQuotaSource
          key={source.key}
          source={source}
          now={now}
          showUsed={showUsed}
          onAccountPress={(accountId) =>
            navigation.navigate("SettingsUsageSourceAccount", {
              environmentId: source.environmentId,
              sourceId: source.id,
              accountId,
            })
          }
        />
      ))}
      {pools.map((pool) => {
        const windows = displayLimitWindows(pool);
        if (windows.length === 0) return null;
        const single = pool.accounts.length === 1 ? pool.accounts[0] : undefined;
        const provider = providerClients.get(pool.driver)?.label ?? pool.driver;
        const account = single && accountName(single, m);
        const count = single?.limits.resetCredits?.availableCount ?? 0;
        const credits =
          count > 0
            ? gt`${plural(
                { count },
                {
                  one: part`${{ count }} reset credit banked`,
                  other: part`${{ count }} reset credits banked`,
                },
              )}`
            : undefined;
        const accountLabel = [provider, account === provider ? null : account, credits]
          .filter(Boolean)
          .join(", ");
        const heading = (
          <View className="min-w-0 shrink grow flex-row items-center gap-2">
            <ProviderIcon provider={pool.driver} size={20} />
            <View className="min-w-0 flex-1">
              <Text className="text-base font-t3-medium text-foreground">{provider}</Text>
              {account && account !== provider ? (
                <Text numberOfLines={1} className="text-sm text-foreground-muted">
                  {account}
                </Text>
              ) : null}
            </View>
            {count > 0 ? (
              <View className="flex-row items-center gap-1" accessible accessibilityLabel={credits}>
                <SymbolView name="ticket" size={13} tintColorClassName="accent-icon" />
                <Text className="text-sm font-t3-medium tabular-nums text-foreground">{count}</Text>
              </View>
            ) : null}
          </View>
        );
        const rows = windows.map((window) => ({
          window,
          details:
            pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, m) : undefined,
        }));
        const inlineHeading = rows.length === 1 && rows[0]?.details?.label === null;
        return (
          <View
            key={pool.driver}
            className={
              Platform.OS === "android"
                ? "gap-4 bg-grouped-card p-4"
                : "gap-4 rounded-[24px] border-continuous bg-grouped-card p-4"
            }
            style={Platform.OS === "android" ? { borderRadius: ANDROID_SHAPE.large } : undefined}
          >
            {inlineHeading ? null : heading}
            {rows.map(({ window, details }) => (
              <PoolWindowRow
                key={`${window.kind}:${window.id}`}
                pool={window}
                color={colors[usageProviderKind(pool.driver) ?? "codex"]}
                now={now}
                environmentIds={
                  selectedEnvironmentIds === null ? null : [...selectedEnvironmentIds]
                }
                heading={inlineHeading ? heading : null}
                accountLabel={accountLabel}
                label={details?.label}
                description={details?.description}
                wide={wide}
              />
            ))}
          </View>
        );
      })}
      {externalLinks.map((link) => (
        <View
          key={`${link.driver}:${link.url}`}
          className={
            Platform.OS === "android"
              ? "gap-3 bg-grouped-card p-4"
              : "gap-3 rounded-xl border border-border-subtle p-4"
          }
          style={Platform.OS === "android" ? { borderRadius: ANDROID_SHAPE.large } : undefined}
        >
          <Text className="text-base font-t3-medium text-foreground">{link.label}</Text>
          <Text className="text-xs text-foreground-muted">{link.accounts.join(", ")}</Text>
          {link.message ? (
            <Text className="text-sm text-foreground-muted">{link.message}</Text>
          ) : null}
          <Pressable
            accessibilityRole="link"
            className="min-h-11 justify-center"
            onPress={() => void tryOpenExternalUrl(link.url)}
          >
            <Text className="text-sm font-t3-medium text-primary">{t("Manage usage")}</Text>
          </Pressable>
        </View>
      ))}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("Usage sources")}
        accessibilityHint={t("Add or edit HTTP usage sources")}
        onPress={() => navigation.navigate("SettingsUsageSources")}
        className={
          Platform.OS === "android"
            ? "flex-row items-center gap-2.5 bg-grouped-card px-4 py-3 active:opacity-60"
            : "min-h-[44px] flex-row items-center gap-2.5 rounded-xl border border-border-subtle px-4 py-3 active:opacity-60"
        }
        style={
          Platform.OS === "android"
            ? { borderRadius: ANDROID_SHAPE.large, minHeight: ANDROID_ROW_MIN_HEIGHT.twoLineItem }
            : undefined
        }
      >
        <SymbolView name="chart.bar" size={16} tintColorClassName="accent-icon" />
        <View className="min-w-0 flex-1">
          <Text className="text-sm font-t3-medium text-foreground">{t("Usage sources")}</Text>
          <Text className="text-xs text-foreground-muted">
            {t("Add or edit HTTP usage sources")}
          </Text>
        </View>
        {Platform.OS === "android" ? null : (
          <SymbolView name="chevron.right" size={13} tintColorClassName="accent-chevron" />
        )}
      </Pressable>
    </View>
  );
}

function MobileLimitNoticesCard(props: {
  readonly notices: readonly string[];
  readonly failedLabels: readonly string[];
}) {
  const t = useUiTranslation();
  const [expanded, setExpanded] = useState(false);
  const { notices, failedLabels } = props;
  if (notices.length === 0 && failedLabels.length === 0) return null;
  const failure =
    failedLabels.length > 0
      ? t("{accounts} could not refresh limits. Showing the last known values.", {
          accounts: failedLabels.join(", "),
        })
      : null;
  const summary =
    failure ??
    (notices.length === 1
      ? summarizeLimitNotice(notices[0]!, t)
      : t("Provider notices ({count})", { count: notices.length }));
  const details = notices.filter((notice) => notice !== summary);

  const isAndroid = Platform.OS === "android";

  return (
    <View
      accessibilityLiveRegion="polite"
      className={
        isAndroid
          ? "overflow-hidden border border-warning-border bg-warning"
          : "rounded-xl border border-warning-border bg-warning px-3.5 py-2.5"
      }
      style={isAndroid ? { borderRadius: ANDROID_SHAPE.medium } : undefined}
    >
      {details.length > 0 ? (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${summary}. ${t("Tap to view details")}`}
            accessibilityState={{ expanded }}
            onPress={() => setExpanded((value) => !value)}
            onLongPress={() => undefined}
            className={
              isAndroid
                ? "flex-row items-center gap-2.5 px-3.5 py-2 active:opacity-70"
                : "min-h-[48px] flex-row items-center gap-2.5 active:opacity-70"
            }
            style={isAndroid ? { minHeight: ANDROID_ROW_MIN_HEIGHT.control } : undefined}
          >
            <SymbolView
              name="exclamationmark.triangle"
              size={15}
              tintColorClassName="accent-warning-foreground"
            />
            <Text
              numberOfLines={
                isAndroid ? (expanded ? undefined : 1) : failure === null ? 2 : undefined
              }
              ellipsizeMode="tail"
              className="min-w-0 flex-1 text-xs font-t3-medium text-warning-foreground"
            >
              {summary}
            </Text>
            <SymbolView
              name={expanded ? "chevron.up" : "chevron.down"}
              size={11}
              tintColorClassName="accent-warning-foreground"
            />
          </Pressable>
          {expanded ? (
            <View
              className={
                isAndroid
                  ? "gap-1.5 border-t border-warning-border/60 px-3.5 py-2.5"
                  : "mt-2 gap-1.5 border-t border-warning-border/60 pt-2"
              }
            >
              {details.map((detail) => (
                <Text key={detail} selectable className="text-xs text-warning-foreground">
                  {detail}
                </Text>
              ))}
            </View>
          ) : null}
        </>
      ) : (
        <View
          className={
            isAndroid
              ? "flex-row items-center gap-2.5 px-3.5 py-2"
              : "flex-row items-center gap-2.5"
          }
          style={isAndroid ? { minHeight: ANDROID_ROW_MIN_HEIGHT.control } : undefined}
        >
          <SymbolView
            name="exclamationmark.triangle"
            size={15}
            tintColorClassName="accent-warning-foreground"
          />
          <Text
            selectable
            className="min-w-0 flex-1 text-xs font-t3-medium text-warning-foreground"
          >
            {summary}
          </Text>
        </View>
      )}
    </View>
  );
}

type AccountScreenProps = StaticScreenProps<{
  accountKey: string;
  windowId: string;
  windowKind: LimitPoolWindow["kind"];
  environmentIds: readonly string[] | null;
}>;

export function UsageLimitAccountScreen({ route }: AccountScreenProps) {
  const t = useUiTranslation();
  const insets = useSafeAreaInsets();
  const showUsed = useAtomValue(usageLimitsShowUsedAtom) === true;
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const { accountKey, windowId, windowKind, environmentIds } = route.params;
  const now = useNowMinuteMs();
  const selectedIds =
    environmentIds === null ? null : new Set(environmentIds.map((id) => EnvironmentId.make(id)));
  const selected =
    selectedIds === null
      ? presentations
      : new Map([...presentations].filter(([id]) => selectedIds.has(id)));
  const accounts = collectLimitAccounts(selected);
  const account = accounts.find((candidate) => candidate.key === accountKey);
  const pool = collectLimitPools(accounts, now)
    .find((candidate) => candidate.driver === account?.driver)
    ?.windows.find((candidate) => candidate.id === windowId && candidate.kind === windowKind);
  const window = pool?.members.find((member) => member.account.key === accountKey)?.window;
  const evenPace = window ? paceRemainingPercent(window, now) : null;
  const reset = pool?.resets.find((candidate) => candidate.member.account.key === accountKey);
  const [revealed, setRevealed] = useState(false);
  const gt = useGT();
  const formattingLocale = useFormattingLocale();
  return (
    <SettingsScreen title={t("Account")}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-5 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        {!account || !window ? (
          <Text className="text-base text-foreground-muted">
            {t("This account is no longer reporting limits on the selected environments.")}
          </Text>
        ) : (
          <>
            <View className="gap-2">
              <View className="flex-row items-center gap-2">
                <ProviderIcon provider={account.driver} size={24} />
                <Text className="flex-1 text-xl font-t3-bold text-foreground">
                  {account.displayName ??
                    providerClients.get(account.driver)?.label ??
                    account.driver}
                </Text>
              </View>
              {account.email ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    revealed ? t("Hide account email") : t("Reveal account email")
                  }
                  onPress={() => setRevealed((value) => !value)}
                  className="min-h-[48px] justify-center"
                >
                  <Text className="text-sm text-foreground-muted">
                    {revealed ? account.email : "••••••@••••••"}
                  </Text>
                </Pressable>
              ) : null}
              {account.plan ? (
                <Text selectable className="text-sm text-foreground-muted">
                  {account.plan}
                </Text>
              ) : null}
            </View>
            <View className="gap-3 rounded-[24px] border-continuous bg-grouped-card p-4">
              <Text className="text-sm font-t3-medium text-foreground">{t(window.label)}</Text>
              <Text className="text-3xl font-t3-bold tabular-nums text-foreground">
                {showUsed ? (
                  <T>
                    <Var>{usageLimitDisplayPercent(remainingPercent(window), true)}</Var>% used
                  </T>
                ) : (
                  <T>
                    <Var>{remainingPercent(window)}</Var>% left
                  </T>
                )}
              </Text>
              {window.resetsAt ? (
                <Text selectable className="text-sm text-foreground-muted">
                  <T>
                    Resets{" "}
                    <Var>
                      {new Date(window.resetsAt).toLocaleString(formattingLocale, {
                        dateStyle: "medium",
                        timeStyle: "short",
                      })}
                    </Var>
                  </T>
                </Text>
              ) : null}
              {evenPace !== null ? (
                <Text className="text-sm text-foreground-muted">
                  {showUsed ? (
                    <T>
                      Even pace: <Var>{usageLimitDisplayPercent(evenPace, true)}</Var>% used by now
                    </T>
                  ) : (
                    t("Even pace: {percent}% left by now", { percent: evenPace })
                  )}
                </Text>
              ) : null}
              {reset && reset.restoresPercent > 0 ? (
                <Text className="text-sm text-foreground-muted">
                  {t("Restores {percent}% of the pool", { percent: reset.restoresPercent })}
                </Text>
              ) : null}
            </View>
            <View className="gap-2 rounded-[24px] border-continuous bg-grouped-card p-4">
              <Text className="text-sm font-t3-medium text-foreground">
                {account.environments.length
                  ? gt({ context: "heading for environments signed in to the account" })`Signed in`
                  : gt({ context: "heading for where account limits come from" })`Source`}
              </Text>
              {account.environments.length ? (
                account.environments.map((environment) => (
                  <Text key={environment.environmentId} className="text-sm text-foreground-muted">
                    {environment.label}
                  </Text>
                ))
              ) : (
                <Text className="text-sm text-foreground-muted">{account.sourceLabel}</Text>
              )}
            </View>
            {account.redeem && account.limits.resetCredits ? (
              <View className="gap-3 rounded-[24px] border-continuous bg-grouped-card p-4">
                <Text className="text-sm font-t3-medium text-foreground">{t("Reset credits")}</Text>
                <ResetCredits
                  key={account.key}
                  environmentId={account.redeem.environmentId}
                  input={account.redeem.input}
                  credits={account.limits.resetCredits}
                  now={now}
                />
              </View>
            ) : null}
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
