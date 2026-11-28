import { useState } from "react";
import { Pressable, TextInput, View } from "react-native";
import Svg, { Path, Circle } from "react-native-svg";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useLocale } from "gt-react-native";
import {
  type UsageSummaryInput,
  type UsageProviderKind,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  formatTokens,
  formatUsd,
  formatPercent,
  enumerateDays,
  enumerateHourStarts,
} from "@t3tools/shared/usageFormat";
import { usagePieSlices, type DailyTotals } from "@t3tools/shared/usageMerge";
import { subscriptionUsage, paymentPatch } from "@t3tools/shared/usagePayments";
import { AppText as Text } from "../../components/ui/AppText";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useUsage, type UsageView } from "../../state/usage";
import { usagePayments } from "../../state/UsageArchiveCoordinator";
import { PROVIDER_ORDER, PROVIDER_LABEL, useProviderColors } from "./usageProviders";
import { UsageDailyChart } from "./UsageDailyChart";
import { buildChartDays, type UsageChartMetric } from "./usageChartData";

export function CumulativeChart({
  days,
  daily,
  metric,
  height,
}: {
  days: readonly string[];
  daily: readonly DailyTotals[];
  metric: UsageChartMetric;
  height: number;
}) {
  const colors = useProviderColors(),
    data = buildChartDays(days, daily, metric);
  const peak = data.reduce((n, d) => n + d.total, 0);
  if (!peak) return null;
  const base = days.map(() => 0);
  return (
    <Svg width="100%" height={height} viewBox={"0 0 300 " + height} preserveAspectRatio="none">
      {PROVIDER_ORDER.map((provider, p) => {
        let running = 0;
        const point = (i: number, v: number) =>
          `${(300 * i) / Math.max(1, days.length - 1)},${height * (1 - v / peak)}`;
        const bottom = base.map((v, i) => point(i, v)).reverse();
        const top = data.map((d, i) => {
          running += d.values[p]?.value ?? 0;
          base[i] = (base[i] ?? 0) + running;
          return point(i, base[i]!);
        });
        return (
          <Path
            key={provider}
            d={"M" + top.join(" L") + " L" + bottom.join(" L") + " Z"}
            fill={colors[provider]}
            fillOpacity={0.7}
            stroke={colors[provider]}
            strokeWidth={1}
          />
        );
      })}
    </Svg>
  );
}
export function Action({
  label,
  press,
  disabled = false,
}: {
  label: string;
  press: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={press}
      className="self-start rounded-lg bg-grouped-card px-3 py-2"
    >
      <Text className={disabled ? "text-foreground-muted" : "text-foreground"}>{label}</Text>
    </Pressable>
  );
}
export function Field({
  label,
  value,
  change,
  numeric = false,
}: {
  label: string;
  value: string;
  change: (v: string) => void;
  numeric?: boolean;
}) {
  return (
    <View className="gap-1">
      <Text className="text-xs text-foreground-muted">{label}</Text>
      <TextInput
        accessibilityLabel={label}
        value={value}
        onChangeText={change}
        keyboardType={numeric ? "decimal-pad" : "default"}
        className="rounded-lg border border-border px-3 py-2 text-foreground"
      />
    </View>
  );
}
function PaymentEditor({ month: initial, close }: { month: string; close: () => void }) {
  const gt = useGT(),
    { book, id, label } = useAtomValue(usagePayments.state),
    [destination] = useState(id),
    [month, setMonth] = useState(initial),
    [draft, setDraft] = useState<Record<string, string>>({}),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(false);
  const save = async () => {
    const patch: Record<string, number | null> = {};
    for (const [key, value] of Object.entries(draft)) {
      const [m, p] = key.split("/");
      if (!m || !p) return;
      const changes = paymentPatch(m, { [p]: value });
      if (!changes) {
        setError(true);
        return;
      }
      Object.assign(patch, changes);
    }
    setBusy(true);
    const saved = destination
      ? await usagePayments.save(destination, patch).catch(() => false)
      : false;
    setBusy(false);
    if (saved) close();
    else setError(true);
  };
  return (
    <View className="gap-3">
      <Text className="text-lg font-t3-semibold text-foreground">
        {gt("Monthly payments")} · {label ?? destination}
      </Text>
      <Text>{gt("Enter amounts in USD. Empty means unknown. Zero means a free month.")}</Text>
      <Field label={gt("Payment month (YYYY-MM)")} value={month} change={setMonth} />
      {/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month) &&
        PROVIDER_ORDER.map((p) => {
          const key = month + "/" + p,
            cents = book[key]?.cents;
          return (
            <Field
              key={p}
              label={PROVIDER_LABEL[p]}
              numeric
              value={draft[key] ?? (cents == null ? "" : (cents / 100).toFixed(2))}
              change={(v) => setDraft({ ...draft, [key]: v })}
            />
          );
        })}
      {error && <Text>{gt("Check the amounts and connection, then try again.")}</Text>}
      <View className="flex-row gap-2">
        <Action
          label={gt("Save payments")}
          press={() => void save()}
          disabled={busy || !Object.keys(draft).length}
        />
        <Action label={gt("Cancel")} press={close} disabled={busy} />
      </View>
    </View>
  );
}
type Share = { provider: UsageProviderKind; value: number };
function Shares({
  title,
  rows,
  format,
}: {
  title: string;
  rows: readonly Share[];
  format: (n: number) => string;
}) {
  const colors = useProviderColors(),
    total = rows.reduce((n, r) => n + r.value, 0),
    circ = 2 * Math.PI * 54;
  return (
    <View className="gap-2 rounded-2xl bg-grouped-card p-4">
      <Text className="font-t3-semibold text-foreground">{title}</Text>
      <View className="items-center">
        <Svg width={138} height={138} viewBox="0 0 140 140">
          {usagePieSlices(rows, total).map(({ row: r, start: offset, fraction }) => {
            const length = circ * fraction,
              start = circ * offset;
            return (
              <Circle
                key={r.provider}
                cx={70}
                cy={70}
                r={54}
                fill="none"
                stroke={colors[r.provider]}
                strokeWidth={20}
                strokeDasharray={[length, circ - length]}
                strokeDashoffset={-start}
                transform="rotate(-90 70 70)"
              />
            );
          })}
        </Svg>
        <Text className="font-t3-semibold text-foreground">{format(total)}</Text>
      </View>
      {rows.map((r) => (
        <View key={r.provider} className="flex-row items-center gap-2">
          <View style={{ backgroundColor: colors[r.provider] }} className="size-2 rounded-full" />
          <Text className="flex-1 text-foreground">{PROVIDER_LABEL[r.provider]}</Text>
          <Text>
            {format(r.value)} · {formatPercent(total ? r.value / total : 0)}
          </Text>
        </View>
      ))}
    </View>
  );
}
export function MobileUsageReport({
  report,
  window: selected,
  selection,
  data,
}: {
  report: boolean;
  window: UsageSummaryInput;
  selection: ReadonlySet<EnvironmentId> | null;
  data: UsageView;
}) {
  const gt = useGT(),
    locale = useLocale(),
    [basis, setBasis] = useState<"api" | "subscription">("api"),
    [edit, setEdit] = useState(false),
    [mode, setMode] = useState<"interval" | "cumulative">("cumulative");
  const sub = !report || basis === "subscription",
    { book, writers, id, targets, label } = useAtomValue(usagePayments.state);
  const dailyWindow: UsageSummaryInput = {
    savedHistory: true,
    sinceDay: selected.sinceDay,
    untilDay: selected.untilDay,
    timeZone: selected.timeZone,
  };
  const hourly = selected.resolution === "hour";
  const dailyData = useUsage(dailyWindow, selection, hourly && sub);
  const billingData = hourly && sub ? dailyData : data;
  const money = (v: number) => formatUsd(v, locale);
  const bill = subscriptionUsage(
    book,
    selected,
    billingData.environments.flatMap((e) =>
      e.summary ? [{ environmentId: e.environmentId, label: e.label, summary: e.summary }] : [],
    ),
    selection,
  );
  const isHourly = selected.resolution === "hour",
    days = isHourly
      ? enumerateHourStarts(selected.sinceTime!, selected.untilTime!)
      : enumerateDays(selected.sinceDay, selected.untilDay),
    daily = isHourly ? bill.hourly.map((r) => ({ ...r, day: r.hourStart })) : bill.daily;
  if (edit)
    return <PaymentEditor month={selected.untilDay.slice(0, 7)} close={() => setEdit(false)} />;
  return (
    <View className="gap-4">
      {report && (
        <>
          <SegmentedControl
            options={[
              { value: "api", label: gt("API cost") },
              { value: "subscription", label: gt("Subscription") },
            ]}
            selected={basis}
            onSelect={setBasis}
          />
        </>
      )}
      {sub && (
        <>
          <Text>
            {gt("Payment environment")} · {label ?? gt("Select an environment")}
          </Text>
          {targets.length > 1 && (
            <View className="flex-row flex-wrap gap-2">
              {targets.map((t) => (
                <Action
                  key={t.id}
                  label={t.label}
                  disabled={t.id === id}
                  press={() => usagePayments.select(t.id)}
                />
              ))}
            </View>
          )}
          <Action
            label={gt("Monthly payments")}
            disabled={!writers.length}
            press={() => setEdit(true)}
          />
          <Text>
            {gt("Full payments for the included months")} ·{" "}
            {bill.providers.size ? money(bill.paid) : gt("Not entered")}
          </Text>
          <Text>
            {gt("Subscription cost for the period")} ·{" "}
            {bill.providers.size ? money(bill.costUsd) : gt("Not entered")}
          </Text>
          <Text>{gt("Monthly payments are prorated by calendar day.")}</Text>
          {bill.missing.size > 0 && (
            <Text>
              {gt("Missing monthly payments")} · {[...bill.missing].join(", ")}
            </Text>
          )}
        </>
      )}
      {sub && bill.providers.size > 0 && !data.isPending && !billingData.isPending && (
        <View className="gap-2">
          <Text className="text-xs text-foreground-muted">{gt("Chart type")}</Text>
          <SegmentedControl
            selected={mode}
            onSelect={setMode}
            options={[
              { value: "interval", label: isHourly ? gt("Hourly") : gt("Daily") },
              { value: "cumulative", label: gt("Cumulative") },
            ]}
          />
          {mode === "cumulative" ? (
            <CumulativeChart days={days} daily={daily} metric="cost" height={180} />
          ) : (
            <UsageDailyChart days={days} daily={daily} metric="cost" height={180} />
          )}
        </View>
      )}
      {!data.environments.some((e) => e.canReadDiagnostics) ? (
        <Text>{gt("Connect an environment to see usage.")}</Text>
      ) : data.isPending || (sub && billingData.isPending) ? (
        <Text>{gt("Scanning provider transcripts…")}</Text>
      ) : report ? (
        <>
          <Shares
            title={gt("Tokens by provider")}
            rows={data.merged.providers.map((p) => ({
              provider: p.provider,
              value: p.totalTokens,
            }))}
            format={formatTokens}
          />
          {!sub || bill.providers.size ? (
            <Shares
              title={sub ? gt("Subscription by provider") : gt("API cost by provider")}
              rows={
                sub
                  ? [...bill.providers].map(([provider, p]) => ({ provider, value: p.costUsd }))
                  : data.merged.providers.map((p) => ({ provider: p.provider, value: p.costUsd }))
              }
              format={money}
            />
          ) : (
            <Text>{gt("No payments entered for this period.")}</Text>
          )}
          {sub &&
            [...bill.providers].map(([provider, amount]) => (
              <View key={provider} className="gap-1">
                <Text className="font-t3-semibold text-foreground">{PROVIDER_LABEL[provider]}</Text>
                <Text>
                  {gt("Full payments for the included months")} · {money(amount.paid)}
                </Text>
                <Text>
                  {gt("Subscription cost for the period")} · {money(amount.costUsd)}
                </Text>
              </View>
            ))}
        </>
      ) : (
        <>
          <Text>{gt("Subscription by model")}</Text>
          {bill.models.map((m) => (
            <Text key={m.provider + "/" + m.model}>
              {m.model} · {money(m.costUsd)}
            </Text>
          ))}
          {bill.unassigned > 0 && (
            <Text>
              {gt("No attributable usage")} · {money(bill.unassigned)}
            </Text>
          )}
        </>
      )}
    </View>
  );
}
