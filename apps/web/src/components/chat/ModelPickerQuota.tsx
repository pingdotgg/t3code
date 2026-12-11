import {
  formatResetsIn,
  pickerQuotaFamilies,
  type pickerQuotaDetails,
} from "@t3tools/shared/usageLimitsCopy";
import { msg, useLocale, useMessages } from "gt-react";
import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";

type PickerQuota = ReturnType<typeof pickerQuotaDetails>["windows"][number];

export function ModelPickerQuotaMeters({
  quotas,
  now,
}: {
  quotas: ReadonlyArray<PickerQuota>;
  now?: number;
}) {
  const m = useMessages();
  const locale = useLocale();
  const percent = new Intl.NumberFormat(locale, { style: "percent" });
  const detailed = now !== undefined;

  return (
    <span
      className={cn(
        "grid gap-x-2",
        quotas.length === 1 ? "grid-cols-1" : "grid-cols-2",
        detailed && "gap-y-2",
      )}
      aria-hidden={detailed ? undefined : true}
    >
      {quotas.map(({ window, label, remaining }) => {
        const exhausted = remaining === 0;
        const low = remaining <= 15;
        const reset = detailed ? formatResetsIn(window, now, m) : null;

        return (
          <span key={window.id} className="flex min-w-0 flex-col gap-0.5">
            <span
              className={cn(
                "flex text-2xs leading-tight",
                detailed
                  ? "items-baseline justify-between gap-1 @max-[12rem]:flex-col @max-[12rem]:items-start @max-[12rem]:gap-0"
                  : "flex-col items-start",
              )}
            >
              <span className="max-w-full truncate text-muted-foreground">{label}</span>
              <span
                className={cn(
                  "shrink-0 font-medium tabular-nums",
                  exhausted ? "text-destructive" : low && "text-warning-foreground",
                )}
              >
                {detailed ? m(msg`${{ remaining }}% left`) : percent.format(remaining / 100)}
              </span>
            </span>
            <span
              className={cn(
                "block h-0.75 overflow-hidden rounded-full bg-foreground/10",
                exhausted && "bg-destructive/25",
              )}
              aria-hidden="true"
            >
              <span
                className={cn("block h-full rounded-full", low ? "bg-warning" : "bg-success")}
                style={{ width: `${remaining}%` }}
              />
            </span>
            {reset ? (
              <span className="text-2xs leading-tight text-muted-foreground">{reset}</span>
            ) : null}
          </span>
        );
      })}
    </span>
  );
}

export function ModelPickerAccountUsage({
  account,
  quotas,
}: {
  account: string;
  quotas: ReadonlyArray<PickerQuota>;
}) {
  const m = useMessages();
  const now = Date.parse(`${useNowMinute()}Z`);
  const families = pickerQuotaFamilies(quotas);

  return (
    <div
      role="group"
      aria-label={m(msg("Usage limits"))}
      className={cn(
        "@container mx-2 mt-2 max-h-27 shrink-0 overflow-y-auto overscroll-contain rounded-md border border-border/70 bg-muted/40 px-2.5 py-1.5",
        families && "max-h-36",
      )}
    >
      <div className="mb-1 truncate text-xs font-medium">{account}</div>
      {families ? (
        <div className="flex flex-col gap-1.5">
          {families.map(({ family, quotas: familyQuotas }) => (
            <div key={family} role="group" aria-label={family}>
              <div className="mb-0.5 truncate text-2xs font-medium leading-tight">{family}</div>
              <ModelPickerQuotaMeters quotas={familyQuotas} now={now} />
            </div>
          ))}
        </div>
      ) : (
        <ModelPickerQuotaMeters quotas={quotas} now={now} />
      )}
    </div>
  );
}
