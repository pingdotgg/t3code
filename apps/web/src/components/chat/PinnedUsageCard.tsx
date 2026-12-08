import { T } from "gt-react";
import { type ProviderInstanceId, type ServerProvider, type UsageLimitSourceSnapshots } from "@t3tools/contracts";

import { useNowMinute } from "../../hooks/useNowMinute";
import { resolveThreadDetailsLimits, resolveThreadHttpQuotas } from "./ThreadDetailsUsage.logic";

/** Remaining limit windows for the selected provider, pinned above the composer. */
export function PinnedUsageCard({
  providerInstanceId,
  model,
  providers,
  sources,
}: {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
}) {
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const resolved = resolveThreadDetailsLimits(providerInstanceId, model, providers, sources, now);
  const quotas = resolveThreadHttpQuotas(providerInstanceId, sources);
  if (!resolved && quotas.length === 0) return null;
  const rows = resolved === null ? [] : resolved.kind === "pool"
      ? resolved.windows.map((window) => ({
          id: window.id,
          label: window.label,
          left: window.remainingPercent,
        }))
      : resolved.limits.windows.map((window) => ({
          id: window.id,
          label: window.label,
          left: Math.round(100 - window.usedPercent),
        }));
  // HTTP quota sources never appear in the provider snapshot, so they are merged in here too.
  const allRows = [
    ...rows,
    ...quotas.map((quota) => ({
      id: quota.key,
      label: quota.accountLabel || quota.window.label,
      left: Math.round(100 - quota.window.usedPercent),
    })),
  ];
  if (allRows.length === 0) return null;

  return (
    <div className="mx-2 mb-2 rounded-2xl border border-[#26262a] bg-[#0f0f10] px-3.5 py-2.5 shadow-[0_10px_30px_rgba(0,0,0,0.55)]">
      <div className="mb-2 text-[13px] font-medium text-[#e2e2e8]"><T>Usage left</T></div>
      <div className="flex flex-col gap-2">
        {allRows.map((row) => (
          <div key={row.id}>
            <div className="mb-1 flex items-center justify-between text-xs">
              <span className="text-[#8f8f97]">{row.label}</span>
              <span className={row.left <= 20 ? "text-[#f85149] tabular-nums" : "text-[#e2e2e8] tabular-nums"}>
                {row.left}%
              </span>
            </div>
            <div className="h-[3px] overflow-hidden rounded-full bg-[#1b1b1e]">
              <div
                className="h-full rounded-full"
                style={{
                  width: `${row.left}%`,
                  background: row.left <= 20 ? "#f85149" : "linear-gradient(90deg,#4c8dff,#a855f7)",
                }}
              />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
