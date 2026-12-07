import { useState } from "react";
import { Pressable, TextInput, View } from "react-native";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";
import type { EnvironmentId, UsageSummaryInput } from "@t3tools/contracts";
import { formatUsd } from "@t3tools/shared/usageFormat";
import { subscriptionUsage, paymentPatch } from "@t3tools/shared/usagePayments";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useUsage, type UsageView } from "../../state/usage";
import { usagePayments } from "../../state/UsageArchiveCoordinator";
import { PROVIDER_ORDER, PROVIDER_LABEL } from "./usageProviders";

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
function Field({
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
        {gt`Monthly payments`} · {label ?? destination}
      </Text>
      <Text>{gt`Enter amounts in USD. Empty means unknown. Zero means a free month.`}</Text>
      <Field label={gt`Payment month (YYYY-MM)`} value={month} change={setMonth} />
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
      {error && <Text>{gt`Check the amounts and connection, then try again.`}</Text>}
      <View className="flex-row gap-2">
        <Button
          size="compact"
          tone="primary"
          label={gt`Save payments`}
          onPress={() => void save()}
          disabled={!Object.keys(draft).length}
          loading={busy}
        />
        <Button size="compact" tone="text" label={gt`Cancel`} onPress={close} disabled={busy} />
      </View>
    </View>
  );
}

export type SubscriptionBill = ReturnType<typeof subscriptionUsage>;

/**
 * Each day's payment is split by every environment's tokens, so an hourly window bills from
 * day-resolution summaries. Null while the usage it splits by is still loading.
 */
export function useSubscriptionBill(
  window: UsageSummaryInput,
  selection: ReadonlySet<EnvironmentId> | null,
  data: UsageView,
  enabled: boolean,
): SubscriptionBill | null {
  const hourly = window.resolution === "hour";
  const days = useUsage(
    {
      savedHistory: true,
      sinceDay: window.sinceDay,
      untilDay: window.untilDay,
      timeZone: window.timeZone,
    },
    selection,
    enabled && hourly,
  );
  const { book } = useAtomValue(usagePayments.state);
  const source = hourly ? days : data;
  if (!enabled || source.isPending) return null;
  return subscriptionUsage(
    book,
    window,
    source.environments.flatMap((e) =>
      e.summary ? [{ environmentId: e.environmentId, label: e.label, summary: e.summary }] : [],
    ),
    selection,
  );
}

/** Stands in for the API summary: the prorated total, with the payments it comes from. */
export function SubscriptionSummary({
  bill,
  month,
}: {
  readonly bill: SubscriptionBill;
  readonly month: string;
}) {
  const gt = useGT(),
    locale = useFormattingLocale(),
    [editing, setEditing] = useState(false);
  const { writers, id, targets, label } = useAtomValue(usagePayments.state);
  const entered = bill.providers.size > 0;
  if (editing) return <PaymentEditor month={month} close={() => setEditing(false)} />;
  return (
    <View className="gap-3">
      <View className="gap-0.5">
        <Text className="text-sm text-foreground-muted">{gt`Subscription cost for the period`}</Text>
        <Text className="text-4xl font-t3-bold tabular-nums text-foreground">
          {entered ? formatUsd(bill.costUsd, locale) : gt`Not entered`}
        </Text>
        <Text className="text-sm text-foreground-muted">
          {gt`Monthly payments are prorated by calendar day.`}
        </Text>
      </View>
      <View className="flex-row items-baseline justify-between gap-3">
        <Text className="shrink text-sm text-foreground-muted">
          {gt`Full payments for the included months`}
        </Text>
        <Text className="text-sm tabular-nums text-foreground">
          {entered ? formatUsd(bill.paid, locale) : gt`Not entered`}
        </Text>
      </View>
      {bill.missing.size > 0 && (
        <Text accessibilityRole="alert" className="text-sm text-foreground-muted">
          {gt`Missing monthly payments`} · {[...bill.missing].join(", ")}
        </Text>
      )}
      <View className="gap-2">
        <Text className="text-xs text-foreground-muted">
          {gt`Payment environment`} · {label ?? gt`Select an environment`}
        </Text>
        {targets.length > 1 && (
          <View className="flex-row flex-wrap gap-2">
            {targets.map((t) => (
              <Chip
                key={t.id}
                label={t.label}
                selected={t.id === id}
                onPress={() => usagePayments.select(t.id)}
              />
            ))}
          </View>
        )}
        <Button
          size="compact"
          label={gt`Monthly payments`}
          disabled={!writers.length}
          onPress={() => setEditing(true)}
        />
      </View>
    </View>
  );
}
