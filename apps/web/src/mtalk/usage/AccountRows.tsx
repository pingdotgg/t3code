import { useNowMinute } from "../../hooks/useNowMinute";
import { ProviderDriverKind } from "@t3tools/contracts";
import {
  collectUsageAccountRows,
  usageRowWindows,
  type UsageAccountRow,
} from "@t3tools/client-runtime/mtalk/usage/rows";
import { T, useGT } from "gt-react";
import { LimitWindows } from "../../components/usage/UsageLimits";
import { RedactedSensitiveText } from "../../components/settings/RedactedSensitiveText";

const PROVIDER_NAMES = { claudeAgent: "Claude", codex: "Codex", antigravity: "Gemini" };

function ReadingAge({ checkedAt }: { readonly checkedAt: string }) {
  const gt = useGT();
  const minute = useNowMinute();
  const minutes = Math.max(
    0,
    Math.floor((Date.parse(`${minute}:00Z`) - Date.parse(checkedAt)) / 60000),
  );
  return gt`Checked ${{ minutes }} min ago`;
}

function AccountRow({ row, now }: { readonly row: UsageAccountRow; readonly now: number }) {
  const gt = useGT();
  const state = row.state;
  const email = row.driver === "antigravity" ? undefined : (state?.email ?? row.account?.email);
  const plan = state?.plan ?? row.account?.plan;
  const windows = usageRowWindows(row);
  const failed = state?.status === "error" || state?.unavailable || !!state?.errorText;
  return (
    <article
      className={
        state?.disabled
          ? "space-y-3 rounded-xl border p-4 opacity-50"
          : "space-y-3 rounded-xl border p-4"
      }
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="text-sm font-medium">
            {email ? (
              <RedactedSensitiveText
                value={email}
                ariaLabel={gt`Toggle account email visibility`}
                revealTooltip={gt`Click to reveal email`}
                hideTooltip={gt`Click to hide email`}
              />
            ) : (
              row.name
            )}
          </div>
          {plan ? <p className="text-xs text-muted-foreground">{plan}</p> : null}
          {state?.creditBalance ? (
            <p className="text-xs text-muted-foreground">{gt`${{ balance: state.creditBalance }} credits`}</p>
          ) : null}
          <p className="text-xs text-muted-foreground">
            {row.sourceLabel} ·{" "}
            <ReadingAge
              checkedAt={row.account?.limits.checkedAt ?? state?.observedAt ?? row.checkedAt}
            />
          </p>
        </div>
        {state && (state.success !== undefined || state.failed !== undefined) ? (
          <p className="text-xs tabular-nums text-muted-foreground">{gt`${{ requests: (state.success ?? 0) + (state.failed ?? 0) }} requests · ${{ failures: state.failed ?? 0 }} failed`}</p>
        ) : null}
      </div>
      {state?.disabled ? (
        <p className="text-xs text-muted-foreground">
          <T>Off</T>
        </p>
      ) : state?.statusMessage || state?.status ? (
        <p className={failed ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
          {state.statusMessage || state.status}
        </p>
      ) : null}
      {state?.cooldownUntil && Date.parse(state.cooldownUntil) > now ? (
        <p className="text-xs text-destructive">{gt`Cooling down until ${{ time: new Date(state.cooldownUntil).toLocaleString() }}`}</p>
      ) : null}
      {state?.errorText ? (
        <details className="text-xs text-destructive" open>
          <summary>
            <T>Full error</T>
          </summary>
          <pre className="mt-2 select-text whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
            {state.errorText}
          </pre>
        </details>
      ) : null}
      {windows.length ? (
        <LimitWindows
          driver={ProviderDriverKind.make(row.driver)}
          windows={windows}
          now={now}
          compact
        />
      ) : null}
    </article>
  );
}

export function UsageAccountRows({
  presentations,
  now,
}: {
  readonly presentations: Parameters<typeof collectUsageAccountRows>[0];
  readonly now: number;
}) {
  const rows = collectUsageAccountRows(presentations);
  return (["claudeAgent", "codex", "antigravity"] as const).map((driver) => {
    const group = rows.filter((row) => row.driver === driver);
    return group.length ? (
      <section key={driver} className="space-y-3">
        <h2 className="text-sm font-medium">{PROVIDER_NAMES[driver]}</h2>
        {group.map((row) => (
          <AccountRow key={row.key} row={row} now={now} />
        ))}
      </section>
    ) : null;
  });
}
