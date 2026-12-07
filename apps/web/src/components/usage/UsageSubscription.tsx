import { useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useLocale } from "gt-react";
import { EnvironmentId, type UsageSummaryInput, type UsageProviderKind } from "@t3tools/contracts";
import { enumerateDays, enumerateHourStarts, formatUsd } from "@t3tools/shared/usageFormat";
import { subscriptionUsage, paymentPatch } from "@t3tools/shared/usagePayments";
import type { EnvironmentUsageStatus } from "../../state/usage";
import { usagePayments } from "../../state/UsageArchiveCoordinator";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
} from "../ui/dialog";
import { PROVIDER_ORDER, PROVIDER_PRESENTATION } from "./usageProviders";
import { UsageProviderChart } from "./UsageProviderChart";

function Payments({ month: initialMonth, close }: { month: string; close: () => void }) {
  const gt = useGT(),
    { book, writers, id, label } = useAtomValue(usagePayments.state);
  const [destination] = useState(id);
  const [month, setMonth] = useState(initialMonth),
    [draft, setDraft] = useState<Record<string, string>>({}),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const save = async () => {
    const patch: Record<string, NonNullable<ReturnType<typeof paymentPatch>>[string]> = {};
    for (const [key, value] of Object.entries(draft)) {
      const [m, p] = key.split("/");
      if (!m || !p) return;
      const change = paymentPatch(m, { [p]: value });
      if (!change) {
        setError(gt`Enter a nonnegative USD amount with up to two decimal places.`);
        return;
      }
      Object.assign(patch, change);
    }
    setBusy(true);
    const saved = destination
      ? await usagePayments.save(destination, patch).catch(() => false)
      : false;
    setBusy(false);
    if (saved) close();
    else setError(gt`Some payments could not be saved. Reconnect and try again.`);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {gt`Monthly payments`} · {label ?? destination}
          </DialogTitle>
          <DialogDescription>
            {gt`Enter the total paid in USD for each provider. Leave it empty for an unknown payment or enter zero for a free month.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <label className="flex items-center justify-between gap-4">
            {gt`Payment month`}
            <Input
              nativeInput
              type="month"
              value={month}
              disabled={busy}
              onChange={(e) => setMonth(e.target.value)}
            />
          </label>
          {PROVIDER_ORDER.map((p) => {
            const key = month + "/" + p,
              cents = book[key]?.cents;
            return (
              <label key={p} className="grid grid-cols-2 items-center gap-4 border-b py-2">
                <span>{PROVIDER_PRESENTATION[p].label}</span>
                <Input
                  nativeInput
                  inputMode="decimal"
                  disabled={!month || busy}
                  placeholder={gt`Not entered`}
                  value={draft[key] ?? (cents == null ? "" : (cents / 100).toFixed(2))}
                  onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
                />
              </label>
            );
          })}
          {error && <p role="alert">{error}</p>}
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={close}>
            {gt`Cancel`}
          </Button>
          <Button
            disabled={busy || destination !== id || !writers.length || !Object.keys(draft).length}
            onClick={() => void save()}
          >
            {gt`Save payments`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export type SubscriptionBill = ReturnType<typeof subscriptionUsage>;

/** Each day's payment is split by every environment's tokens, so bills need day-resolution summaries. */
export function subscriptionDayWindow(window: UsageSummaryInput): UsageSummaryInput {
  return {
    savedHistory: true,
    sinceDay: window.sinceDay,
    untilDay: window.untilDay,
    timeZone: window.timeZone,
  };
}

function billSources(environments: readonly EnvironmentUsageStatus[]) {
  return environments.flatMap((e) =>
    e.summary ? [{ environmentId: e.environmentId, label: e.label, summary: e.summary }] : [],
  );
}

export function useSubscriptionBill(
  window: UsageSummaryInput,
  environments: readonly EnvironmentUsageStatus[],
  selection: ReadonlySet<EnvironmentId> | null,
  hidden: ReadonlySet<UsageProviderKind>,
): SubscriptionBill {
  const { book } = useAtomValue(usagePayments.state);
  return subscriptionUsage(book, window, billSources(environments), selection, hidden);
}

export function UsagePaymentControls({ month }: { readonly month: string }) {
  const gt = useGT(),
    [editing, setEditing] = useState(false);
  const { writers, id, targets } = useAtomValue(usagePayments.state);
  return (
    <div className="flex min-w-0 items-center justify-between gap-2">
      <select
        aria-label={gt`Payment environment`}
        className="h-7 min-w-0 max-w-44 truncate rounded-md border border-input bg-background px-1.5 text-xs text-foreground"
        value={id ?? ""}
        onChange={(e) => usagePayments.select(EnvironmentId.make(e.target.value))}
      >
        {!id && <option value="">{gt`Select an environment`}</option>}
        {targets.map((t) => (
          <option key={t.id} value={t.id}>
            {t.label}
          </option>
        ))}
      </select>
      <Button
        size="xs"
        variant="outline"
        disabled={!writers.length}
        onClick={() => setEditing(true)}
      >
        {gt`Monthly payments`}
      </Button>
      {editing && <Payments month={month} close={() => setEditing(false)} />}
    </div>
  );
}

export function UsageSubscriptionModelDialog({
  focus,
  window,
  environments,
  selection,
  hidden,
  hour12,
  onClose,
}: {
  readonly focus: { readonly provider: UsageProviderKind; readonly model: string };
  readonly window: UsageSummaryInput;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selection: ReadonlySet<EnvironmentId> | null;
  readonly hidden: ReadonlySet<UsageProviderKind>;
  readonly hour12: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT(),
    locale = useLocale();
  const { book } = useAtomValue(usagePayments.state);
  const detail = subscriptionUsage(
    book,
    window,
    billSources(environments),
    selection,
    hidden,
    focus,
  );
  const hourly = window.resolution === "hour";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{focus.model}</DialogTitle>
          <DialogDescription>
            {PROVIDER_PRESENTATION[focus.provider].label} · {gt`Attributed cost`} ·{" "}
            {detail.providers.size ? formatUsd(detail.costUsd, locale) : gt`Not entered`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <UsageProviderChart
            providers={[focus.provider]}
            days={enumerateDays(window.sinceDay, window.untilDay)}
            daily={detail.daily}
            hours={hourly ? enumerateHourStarts(window.sinceTime!, window.untilTime!) : []}
            hourly={detail.hourly}
            metric="cost"
            referenceTime={window.untilTime}
            resolution={hourly ? "hour" : "day"}
            timeZone={window.timeZone}
            hour12={hour12}
          />
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
