import type { DpPairDigestView } from "@t3tools/shared/commandViews/types";
import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import { Badge } from "../../ui/badge";
import { digestLastCheckIn } from "./commandViewPanel.logic";

const usd = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" });

function DigestRow(props: { readonly label: string; readonly children: ReactNode }) {
  return (
    <>
      <dt className="flex min-h-7 items-center text-muted-foreground">{props.label}</dt>
      <dd className="flex min-h-7 min-w-0 flex-wrap items-center gap-1.5 text-foreground/90">
        {props.children}
      </dd>
    </>
  );
}

export function DpDigestView({ view }: { readonly view: DpPairDigestView }) {
  const gt = useGT();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const lastCheckIn = digestLastCheckIn(view);
  const lastCheckInText =
    lastCheckIn === undefined ? "" : formatDayAwareTimestamp(lastCheckIn, timestampFormat);
  const spend = view.spend;
  const spendRatio =
    spend === undefined || spend.ceilingUsd <= 0
      ? undefined
      : Math.min(1, Math.max(0, spend.spentUsd / spend.ceilingUsd));
  return (
    <dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-3">
      {view.state || view.mode ? (
        <DigestRow label={gt("Run")}>
          {view.state ? <span>{view.state}</span> : null}
          {view.state && view.mode ? (
            <span aria-hidden className="text-muted-foreground/60">
              ·
            </span>
          ) : null}
          {view.mode ? <span className="text-muted-foreground">{view.mode}</span> : null}
        </DigestRow>
      ) : null}
      {spend ? (
        <DigestRow label={gt("Spend")}>
          <span className="tabular-nums">
            {gt("{spent} of {ceiling}", {
              spent: usd.format(spend.spentUsd),
              ceiling: usd.format(spend.ceilingUsd),
            })}
          </span>
          {spendRatio === undefined ? null : (
            <span
              role="meter"
              aria-label={gt("Spend against ceiling")}
              aria-valuemin={0}
              aria-valuemax={spend.ceilingUsd}
              aria-valuenow={Math.min(spend.spentUsd, spend.ceilingUsd)}
              aria-valuetext={gt("{spent} of {ceiling}", {
                spent: usd.format(spend.spentUsd),
                ceiling: usd.format(spend.ceilingUsd),
              })}
              className="relative h-1 w-20 overflow-hidden rounded-full bg-muted"
            >
              <span
                className={
                  spendRatio >= 1
                    ? "block h-full rounded-full bg-warning"
                    : "block h-full rounded-full bg-foreground/72"
                }
                style={{ width: `${spendRatio * 100}%` }}
              />
            </span>
          )}
        </DigestRow>
      ) : null}
      {view.flags.length > 0 ? (
        <DigestRow label={gt("Flags")}>
          {view.flags.map((flag) => (
            <Badge key={flag} variant="warning">
              {flag}
            </Badge>
          ))}
        </DigestRow>
      ) : null}
      {lastCheckInText ? (
        <DigestRow label={gt("Last check-in")}>{lastCheckInText}</DigestRow>
      ) : null}
    </dl>
  );
}
