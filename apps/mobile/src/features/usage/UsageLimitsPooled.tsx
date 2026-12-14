import { useAtomCommand } from "../../state/use-atom-command";
import { saveMobilePreferences, usageLimitsShowUsedAtom } from "../../state/preferences";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId } from "@t3tools/contracts";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  limitChartMembers,
  remainingPercent,
  usageLimitDisplayPercent,
  type LimitPool,
} from "@t3tools/shared/usageLimits";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  ledgerCountdown,
  ledgerDisplay,
  ledgerLines,
  ledgerMachineValues,
  ledgerScheduleLines,
  ledgerStatus,
  ledgerTotal,
} from "@t3tools/shared/usageLimitsCopy";
import { filterLedgerRows, type LedgerRow } from "@t3tools/shared/usageLimitLedger";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { use, useState } from "react";
import { Pressable, View } from "react-native";
import { useNowMinuteMs } from "../../lib/clock";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { LimitChart } from "./LimitChart";
import { ProviderIcon } from "../../components/ProviderIcon";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { environmentPresentations } from "../../state/presentation";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { useAtomValueWhileVisible } from "../home/home-route-visibility";
import { ResetCredits, resetLabels } from "./UsageLimitsSection";
import { usageProviderKind, useProviderColors } from "./usageProviders";

type Ledger = ReturnType<typeof ledgerDisplay>;

function BalanceLines({
  row,
  fields,
  now,
  used,
  clock,
  color,
  detail = false,
  wide = false,
}: {
  readonly row: LedgerRow;
  readonly fields: Ledger["fields"];
  readonly now: number;
  readonly used: boolean;
  readonly clock: boolean;
  readonly color: string;
  readonly detail?: boolean;
  readonly wide?: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
  const accent = normalizeProviderAccentColor(row.account.accentColor) ?? color;
  return (
    <View className={wide ? "flex-row flex-wrap gap-4" : detail ? "gap-5" : "gap-2.5"}>
      {ledgerLines(row, fields, now, used, clock, m).map(
        ({ key, cell, balance, label, stamp, fill, flag, tick }) => (
          <View key={key} className={wide ? "min-w-40 flex-1 gap-1" : "gap-1"}>
            <View className="flex-row flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <Text className="text-xs font-t3-medium text-foreground-muted">{label}</Text>
              <Text
                className={
                  cell?.remaining === 0 && !cell.stale
                    ? "text-sm font-t3-medium text-danger-foreground"
                    : !cell || cell.locked || cell.stale
                      ? "text-xs text-foreground-muted"
                      : "text-sm font-t3-medium tabular-nums text-foreground"
                }
              >
                {balance}
              </Text>
              {flag ? (
                <Text
                  className={
                    cell?.late ? "text-xs text-foreground-muted" : "text-xs text-warning-foreground"
                  }
                >
                  {flag}
                </Text>
              ) : null}
              {stamp && !cell?.locked ? (
                <Text className="ml-auto text-xs tabular-nums text-foreground-muted">{stamp}</Text>
              ) : null}
            </View>
            {cell ? (
              <>
                <View className="h-1 rounded-sm bg-foreground/15">
                  <View
                    className={
                      cell.locked || cell.stale
                        ? "h-1 rounded-sm bg-foreground-tertiary"
                        : "h-1 rounded-sm"
                    }
                    style={{
                      width: `${fill}%`,
                      ...(!cell.locked && !cell.stale && { backgroundColor: accent }),
                    }}
                  />
                  {cell.overPace && tick !== null ? (
                    <View
                      className="absolute -top-0.5 h-2 w-px bg-foreground"
                      style={{ left: `${tick}%` }}
                    />
                  ) : null}
                </View>
                {cell.locked && <Text className="text-xs text-foreground-muted">{stamp}</Text>}
                {detail && tick !== null ? (
                  <Text className="text-xs text-foreground-muted">
                    {used ? gt`Time elapsed` : gt`Time left`} · {tick}%
                  </Text>
                ) : null}
              </>
            ) : null}
          </View>
        ),
      )}
    </View>
  );
}

function ProviderLedger({
  pool,
  now,
  wide,
  environmentIds,
  used,
  reveal,
  clock,
  graph,
}: {
  readonly pool: LimitPool;
  readonly now: number;
  readonly wide: boolean;
  readonly environmentIds: readonly string[] | null;
  readonly used: boolean;
  readonly reveal: boolean;
  readonly clock: boolean;
  readonly graph: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const colors = useProviderColors();
  const [schedule, setSchedule] = useState(false);
  const [windowId, setWindowId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const [low, setLow] = useState(false);
  const [all, setAll] = useState(false);
  const { rows, fields, scheduled, names, next, summary } = ledgerDisplay(pool, now, reveal, m);
  const selected = scheduled.find((s) => s.window.id === windowId) ?? next;
  const large = rows.length > 8;
  const shown = filterLedgerRows(rows, large ? query : "", large && low);
  const color =
    pool.driver === "codex" ? "#78a9ed" : colors[usageProviderKind(pool.driver) ?? "codex"];
  const provider =
    pool.driver === "claudeAgent"
      ? "Claude Code"
      : (providerClients.get(pool.driver)?.label ?? pool.driver);
  const count = rows.length;
  const first = next?.steps[0];
  return (
    <View className="rounded-2xl border-continuous bg-grouped-card px-4">
      <View className="min-h-[46px] flex-row flex-wrap content-center items-center gap-x-2">
        <ProviderIcon provider={pool.driver} size={18} />
        <Text className="text-base font-t3-medium text-foreground">{provider}</Text>
        {count > 1 && <Text className="text-xs text-foreground-muted">{summary}</Text>}
        {first && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`${{ provider }} · Schedule`}
            accessibilityState={{ expanded: schedule }}
            className="ml-auto min-h-[46px] flex-row items-center gap-1 active:opacity-60"
            onPress={() => setSchedule(!schedule)}
          >
            <Text className="text-xs font-t3-medium text-foreground">{gt`Schedule`}</Text>
            <SymbolView
              accessibilityLabel=""
              name={schedule ? "chevron.up" : "chevron.down"}
              size={11}
              tintColorClassName="accent-foreground-muted"
            />
          </Pressable>
        )}
      </View>
      {next && first && !schedule && count > 1 && (
        <Text className="pb-2 text-xs text-foreground-muted">
          {gt`Next`} · {names.get(first.changes[0]!.account.key)} · {next.label} ·{" "}
          {ledgerCountdown(first.at, now, m)}
        </Text>
      )}
      {schedule && selected && (
        <View className="gap-2 border-t border-border pb-3">
          <View className="flex-row flex-wrap items-center gap-x-4">
            {scheduled.map(({ window, label }) => (
              <Pressable
                key={window.id}
                accessibilityRole="button"
                accessibilityState={{ selected: window.id === selected.window.id }}
                accessibilityLabel={`${provider} · ${gt`Schedule`} · ${label}`}
                onPress={() => setWindowId(window.id)}
                className="min-h-[46px] min-w-[46px] justify-center"
              >
                <Text
                  className={
                    window.id === selected.window.id
                      ? "text-sm font-t3-bold text-foreground"
                      : "text-sm text-foreground-muted"
                  }
                >
                  {label}
                </Text>
              </Pressable>
            ))}
          </View>
          <Text className="text-xs text-foreground-muted">{gt`Assumes no further use`}</Text>
          {ledgerScheduleLines(selected, names, used, m).map((step) => (
            <View key={step.at} className="gap-1 border-t border-border pt-2">
              <View className="flex-row flex-wrap items-baseline justify-between gap-x-2">
                <Text className="text-sm font-t3-medium text-foreground">
                  {ledgerCountdown(step.at, now, m)}
                </Text>
                <Text className="text-xs text-foreground">{step.delta}</Text>
                <Text className="text-xs text-foreground-muted">{step.ready}</Text>
              </View>
              {step.changes.map((change) => (
                <Text key={change} className="text-xs text-foreground-muted">
                  {change}
                </Text>
              ))}
            </View>
          ))}
        </View>
      )}
      {graph &&
        fields.flatMap((field) => {
          const members = limitChartMembers(field.window);
          return members.length > 0
            ? [
                <View key={field.window.id} className="gap-2 border-t border-border py-3">
                  <Text className="text-sm font-t3-medium text-foreground">{field.label}</Text>
                  <LimitChart
                    members={members}
                    color={color}
                    openDetails={(member) =>
                      navigation.navigate("SettingsUsageAccount", {
                        accountKey: member.account.key,
                        environmentIds,
                      })
                    }
                  />
                </View>,
              ]
            : [];
        })}
      {count > 1 && (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          className="min-h-[46px] justify-center gap-2 border-t border-border py-2 active:opacity-60"
          onPress={() => setExpanded(!expanded)}
        >
          <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1">
            <SymbolView
              accessibilityLabel=""
              name={expanded ? "chevron.down" : "chevron.right"}
              size={11}
              tintColorClassName="accent-foreground-muted"
            />
            <Text className="text-xs text-foreground-muted">{gt`Pool average`}</Text>
            {!expanded &&
              fields.map((field) => (
                <Text
                  key={field.window.id}
                  className="text-xs font-t3-medium tabular-nums text-foreground"
                >
                  {field.label} {ledgerTotal(field, count, used, m).compact}
                </Text>
              ))}
          </View>
          {expanded &&
            fields.map((field) => {
              const total = ledgerTotal(field, count, used, m);
              return (
                <Text key={field.window.id} className="text-xs text-foreground">
                  {[field.label, total.label, total.detail].filter(Boolean).join(" · ")}
                </Text>
              );
            })}
        </Pressable>
      )}
      {large && (
        <View className="flex-row items-center gap-4 border-t border-border">
          <AppTextInput
            value={query}
            onChangeText={setQuery}
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel={gt`Find account`}
            placeholder={gt`Find account`}
            className="min-h-[46px] flex-1 text-sm text-foreground"
          />
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: low }}
            onPress={() => setLow(!low)}
            className="min-h-[46px] justify-center"
          >
            <Text
              className={low ? "text-sm text-warning-foreground" : "text-sm text-foreground-muted"}
            >
              {gt`Low`} ≤10%
            </Text>
          </Pressable>
        </View>
      )}
      {shown.slice(0, all ? undefined : 12).map((row) => {
        const { account } = row;
        return (
          <Pressable
            key={account.key}
            accessibilityRole="button"
            accessibilityHint={gt`Show account details`}
            onPress={() =>
              navigation.navigate("SettingsUsageAccount", {
                accountKey: account.key,
                environmentIds,
              })
            }
            className="gap-2 border-t border-border py-3 active:opacity-60"
          >
            <View className="flex-row items-center gap-2">
              <Text
                numberOfLines={1}
                className="min-w-0 flex-1 text-sm font-t3-bold text-foreground"
              >
                {names.get(account.key)}
              </Text>
              {row.ready && <View className="size-1.5 rounded-full bg-emerald-500" />}
              <Text
                className={
                  row.status === "blocked"
                    ? "max-w-[55%] text-xs text-danger-foreground"
                    : "max-w-[55%] text-xs text-foreground-muted"
                }
              >
                {ledgerStatus(row, m)}
              </Text>
              <SymbolView
                accessibilityLabel=""
                name="chevron.right"
                size={11}
                tintColorClassName="accent-foreground-muted"
              />
            </View>
            {account.readings || account.limits.resetCredits?.availableCount ? (
              <View className="flex-row flex-wrap gap-x-4">
                {account.readings && (
                  <Text className="text-xs text-foreground-muted">
                    {gt`${{ count: account.readings.length }} machines`} ·{" "}
                    {gt`Latest from ${{ machine: account.readings[0]!.label }}`}
                  </Text>
                )}
                {account.limits.resetCredits?.availableCount ? (
                  <Text className="text-xs text-foreground-muted">
                    {gt`Reset credits`} · {account.limits.resetCredits.availableCount}
                  </Text>
                ) : null}
              </View>
            ) : null}
            <BalanceLines
              row={row}
              fields={fields}
              now={now}
              used={used}
              clock={clock}
              wide={wide}
              color={color}
            />
          </Pressable>
        );
      })}
      {!shown.length && (
        <Text className="py-4 text-sm text-foreground-muted">{gt`No matching accounts`}</Text>
      )}
      {shown.length > 12 && (
        <Pressable
          accessibilityRole="button"
          onPress={() => setAll(!all)}
          className="min-h-[46px] justify-center border-t border-border"
        >
          <Text className="text-center text-sm text-primary">
            {all ? gt`Show less` : gt`Show all ${{ count: shown.length }} accounts`}
          </Text>
        </Pressable>
      )}
      {fields.map((field) =>
        field.description ? (
          <Text key={field.window.id} className="pb-2 text-xs text-foreground-muted">
            {field.description}
          </Text>
        ) : null,
      )}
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
  const usagePreference = useAtomValue(usageLimitsShowUsedAtom);
  const showUsed = usagePreference === true;
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const [reveal, setReveal] = useState(false);
  const [clock, setClock] = useState(false);
  const [mode, setMode] = useState<"bars" | "chart">("bars");
  const presentations = useAtomValueWhileVisible(
    environmentPresentations.presentationsWithProvidersAtom,
    use(NativeWorkspaceTabActivityContext)?.active ?? true,
  );
  const selected =
    selectedEnvironmentIds === null
      ? presentations
      : new Map([...presentations].filter(([id]) => selectedEnvironmentIds.has(id)));
  const pools = collectLimitPools(collectLimitAccounts(selected), now);
  const quotaSources = collectHttpQuotaSources(selected);
  const m = useMessages();
  const notices = collectLimitNotices(selected, m, reveal);
  const externalLinks = collectExternalUsageLinks(selected, m);
  const gt = useGT();
  return (
    <View className="gap-3">
      <View className="gap-2">
        <Text className="font-t3-medium">{gt`Plan limits`}</Text>
        <SegmentedControl
          selected={mode}
          onSelect={setMode}
          options={[
            { value: "bars", label: gt({ context: "usage limits display" })`Bars` },
            { value: "chart", label: gt({ context: "usage limits display" })`Chart` },
          ]}
        />
      </View>
      {pools.length === 0 &&
      notices.length === 0 &&
      failedLabels.length === 0 &&
      externalLinks.length === 0 &&
      quotaSources.length === 0 ? (
        <Text className="py-12 text-center text-base text-foreground-muted">
          {selected.size === 0
            ? gt`Select an environment to see limits.`
            : gt`No provider on the selected environments reports subscription limits.`}
        </Text>
      ) : null}
      {quotaSources.map((source) => (
        <View key={source.key} className="gap-3 rounded-[24px] bg-grouped-card p-4">
          <Text className="text-base font-t3-medium text-foreground">{source.label}</Text>
          {source.quotaAccounts?.map((account) => (
            <View key={account.id} className="gap-1">
              <Text className="text-sm font-t3-medium text-foreground">{account.label}</Text>
              {account.windows.map((window) => {
                const remaining = remainingPercent(window);
                const reset = resetLabels(window, now, m);
                return (
                  <View key={window.id} className="flex-row justify-between gap-3">
                    <Text className="shrink text-sm text-foreground-muted">{window.label}</Text>
                    <Text className="text-sm text-foreground-muted">
                      {showUsed
                        ? gt`${{ used: usageLimitDisplayPercent(remaining, true) }}% used`
                        : gt`${{ remaining }}% left`}
                      {reset ? ` · ${reset.compact}` : ""}
                    </Text>
                  </View>
                );
              })}
            </View>
          ))}
        </View>
      ))}
      {pools.length > 0 && (
        <View className="-mb-1 flex-row flex-wrap items-center justify-between gap-x-4 px-1">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={reveal ? gt`Hide emails` : gt`Show emails`}
            accessibilityState={{ selected: reveal }}
            onPress={() => setReveal(!reveal)}
            className="min-h-[46px] flex-row items-center gap-1.5 active:opacity-60"
          >
            <SymbolView
              accessibilityLabel=""
              name={reveal ? "eye.slash" : "eye"}
              size={14}
              tintColorClassName="accent-foreground-muted"
            />
            <Text className="text-xs text-foreground-muted">
              {reveal ? gt`Hide emails` : gt`Show emails`}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={showUsed ? gt`Quota used` : gt`Quota left`}
            accessibilityState={{ selected: showUsed }}
            disabled={usagePreference === null}
            onPress={() => void savePreferences({ usageLimitsShowUsed: !showUsed })}
            className="min-h-[46px] flex-row items-center gap-1 active:opacity-60"
          >
            <Text className="text-xs text-foreground-muted">
              {showUsed ? gt`Quota used` : gt`Quota left`}
            </Text>
            <SymbolView
              accessibilityLabel=""
              name="arrow.left.arrow.right"
              size={12}
              tintColorClassName="accent-foreground-muted"
            />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={clock ? gt`Reset time` : gt`Countdown`}
            accessibilityState={{ selected: clock }}
            onPress={() => setClock(!clock)}
            className="min-h-[46px] flex-row items-center gap-1 active:opacity-60"
          >
            <SymbolView
              accessibilityLabel=""
              name="clock"
              size={13}
              tintColorClassName="accent-foreground-muted"
            />
            <Text className="text-xs text-foreground-muted">
              {clock ? gt`Reset time` : gt`Countdown`}
            </Text>
          </Pressable>
        </View>
      )}
      {pools.map((pool) => (
        <ProviderLedger
          key={pool.driver}
          pool={pool}
          now={now}
          used={showUsed}
          clock={clock}
          wide={wide}
          reveal={reveal}
          graph={mode === "chart"}
          environmentIds={selectedEnvironmentIds === null ? null : [...selectedEnvironmentIds]}
        />
      ))}
      {externalLinks.map((link) => (
        <View
          key={`${link.driver}:${link.url}`}
          className="gap-3 rounded-xl border border-border-subtle p-4"
        >
          <Text className="text-base font-t3-medium text-foreground">{link.label}</Text>
          <Text className="text-xs text-foreground-muted">{link.accounts.join(", ")}</Text>
          {link.message ? (
            <Text className="text-sm text-foreground-muted">{link.message}</Text>
          ) : null}
          <Pressable
            accessibilityRole="link"
            className="min-h-[46px] justify-center"
            onPress={() => void tryOpenExternalUrl(link.url)}
          >
            <Text className="text-sm font-t3-medium text-primary">
              <T>Manage usage</T>
            </Text>
          </Pressable>
        </View>
      ))}
      {notices.length > 0 || failedLabels.length > 0 ? (
        <View
          accessible
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="flex-row items-start gap-2 rounded-xl border border-warning-border bg-warning px-3.5 py-3"
        >
          <SymbolView
            name="exclamationmark.triangle"
            size={16}
            tintColorClassName="accent-warning-foreground"
          />
          <View className="min-w-0 flex-1 gap-0.5">
            {notices.map((notice) => (
              <Text key={notice} className="text-sm font-t3-medium text-warning-foreground">
                {notice}
              </Text>
            ))}
            {failedLabels.length > 0 ? (
              <Text className="text-sm font-t3-medium text-warning-foreground">
                <T>
                  <Var>{failedLabels.join(", ")}</Var> could not refresh limits. Showing the last
                  known values.
                </T>
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}

type AccountScreenProps = StaticScreenProps<{
  accountKey: string;
  environmentIds: readonly string[] | null;
}>;

export function UsageLimitAccountScreen({ route }: AccountScreenProps) {
  const insets = useSafeAreaInsets();
  const showUsed = useAtomValue(usageLimitsShowUsedAtom) === true;
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const { accountKey, environmentIds } = route.params;
  const now = useNowMinuteMs();
  const selectedIds =
    environmentIds === null ? null : new Set(environmentIds.map((id) => EnvironmentId.make(id)));
  const selected =
    selectedIds === null
      ? presentations
      : new Map([...presentations].filter(([id]) => selectedIds.has(id)));
  const accounts = collectLimitAccounts(selected);
  const account = accounts.find((candidate) => candidate.key === accountKey);
  const m = useMessages();
  const colors = useProviderColors();
  const pool = collectLimitPools(accounts, now).find(
    (candidate) => candidate.driver === account?.driver,
  );
  const ledger = pool && ledgerDisplay(pool, now, false, m);
  const row = ledger?.rows.find((item) => item.account.key === accountKey);
  const [revealed, setRevealed] = useState(false);
  const gt = useGT();
  return (
    <SettingsScreen title={gt({ context: "screen title" })`Account`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-5 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        {!account || !ledger || !row ? (
          <Text className="text-base text-foreground-muted">
            <T>This account is no longer reporting limits on the selected environments.</T>
          </Text>
        ) : (
          <>
            <View className="gap-2">
              <View className="flex-row items-center gap-2">
                <ProviderIcon provider={account.driver} size={24} />
                <Text className="flex-1 text-xl font-t3-bold text-foreground">
                  {ledger.names.get(accountKey) ??
                    providerClients.get(account.driver)?.label ??
                    account.driver}
                </Text>
              </View>
              {account.email ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={revealed ? gt`Hide account email` : gt`Reveal account email`}
                  onPress={() => setRevealed((value) => !value)}
                  className="min-h-[44px] justify-center"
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
            <View className="gap-3 rounded-2xl border-continuous bg-grouped-card p-4">
              <Text className="text-sm font-t3-medium text-foreground">{ledgerStatus(row, m)}</Text>
              <BalanceLines
                row={row}
                fields={ledger.fields}
                now={now}
                used={showUsed}
                clock
                detail
                color={
                  account.driver === "codex"
                    ? "#78a9ed"
                    : colors[usageProviderKind(account.driver) ?? "codex"]
                }
              />
            </View>
            <View className="gap-2 rounded-2xl border-continuous bg-grouped-card p-4">
              {account.readings ? (
                <>
                  <Text className="text-sm font-t3-medium text-foreground">
                    {gt`${{ count: account.readings.length }} machines`} ·{" "}
                    {gt`Latest from ${{ machine: account.readings[0]!.label }}`}
                  </Text>
                  {account.readings.map((reading, index) => (
                    <View key={reading.environmentId} className="gap-1 border-t border-border pt-2">
                      <View className="flex-row flex-wrap justify-between gap-1">
                        <Text className="text-sm font-t3-medium text-foreground">
                          {reading.label}
                        </Text>
                        <Text className="text-xs text-foreground-muted">
                          {index === 0 ? gt`Counted` : gt`Other reading`} ·{" "}
                          {new Date(reading.checkedAt).toLocaleString(undefined, {
                            dateStyle: "short",
                            timeStyle: "short",
                          })}
                        </Text>
                      </View>
                      <Text className="text-sm text-foreground-muted">
                        {ledgerMachineValues(reading, showUsed, m)}
                      </Text>
                    </View>
                  ))}
                </>
              ) : (
                <>
                  <Text className="text-sm font-t3-medium text-foreground">
                    {account.environments.length
                      ? gt({
                          context: "heading for environments signed in to the account",
                        })`Signed in`
                      : gt({ context: "heading for where account limits come from" })`Source`}
                  </Text>
                  {account.environments.length ? (
                    account.environments.map((environment) => (
                      <Text
                        key={environment.environmentId}
                        className="text-sm text-foreground-muted"
                      >
                        {environment.label}
                      </Text>
                    ))
                  ) : (
                    <Text className="text-sm text-foreground-muted">{account.sourceLabel}</Text>
                  )}
                </>
              )}
            </View>
            {account.redeem && account.limits.resetCredits ? (
              <View className="gap-3 rounded-[24px] border-continuous bg-grouped-card p-4">
                <Text className="text-sm font-t3-medium text-foreground">
                  <T>Reset credits</T>
                </Text>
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
