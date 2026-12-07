import type { UsageProviderKind } from "@t3tools/contracts";
import { formatPercent } from "@t3tools/shared/usageFormat";
import type { usageModelShares } from "@t3tools/shared/usageMerge";
import { useGT, useLocale } from "gt-react";
import type { CSSProperties } from "react";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { modelShareColor } from "./usageBreakdown";
import { PROVIDER_PRESENTATION } from "./usageProviders";

export interface ModelShareRow {
  readonly key: string;
  readonly provider: UsageProviderKind;
  readonly model: string;
  readonly value: number;
}
type ModelShareGroups = ReturnType<typeof usageModelShares<ModelShareRow>>;

const UNATTRIBUTED_FILL =
  "repeating-linear-gradient(135deg, color-mix(in oklab, var(--foreground) 34%, var(--background)) 0 2px, transparent 2px 4px)";

/** Pointer-only overview; the model table below carries every figure. */
export function UsageModelShareBar({
  groups,
  unattributed,
  format,
  activeKey,
  onActiveKeyChange,
}: {
  readonly groups: ModelShareGroups;
  readonly unattributed: number;
  readonly format: (value: number) => string;
  readonly activeKey: string | null;
  readonly onActiveKeyChange: (key: string | null) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const total = groups.reduce((sum, group) => sum + group.value, unattributed);
  if (total <= 0) return null;
  const share = (value: number) => formatPercent(value / total, undefined, locale);
  const activeProvider = groups.find((group) =>
    group.models.some((model) => model.key === activeKey),
  )?.provider;
  const segment = (key: string, value: number, label: string, style: CSSProperties) => (
    <SharedTooltipTrigger
      key={key}
      render={
        <div
          className={cn(
            "h-full min-w-1 rounded-xs transition-opacity",
            activeKey !== null && activeKey !== key && "opacity-30",
          )}
          style={{ flex: `${value} 1 0`, ...style }}
          onPointerEnter={() => onActiveKeyChange(key)}
          onPointerLeave={() => onActiveKeyChange(null)}
        />
      }
      label={
        <>
          {label} · {format(value)} · {share(value)}
        </>
      }
    />
  );
  const groupClass = "flex h-full min-w-0 gap-0.5";
  return (
    <div aria-hidden className="flex flex-col gap-1.5 pb-2">
      <div className="flex h-2.5 gap-1.5 [&>*:first-child>*:first-child]:rounded-l-full [&>*:last-child>*:last-child]:rounded-r-full">
        {groups.map((group) => (
          <div key={group.provider} className={groupClass} style={{ flex: `${group.value} 1 0` }}>
            {group.models.map((model) =>
              segment(model.key, model.value, model.model, {
                backgroundColor: modelShareColor(
                  PROVIDER_PRESENTATION[group.provider].color,
                  model.shade,
                ),
              }),
            )}
          </div>
        ))}
        {unattributed > 0 ? (
          <div className={groupClass} style={{ flex: `${unattributed} 1 0` }}>
            {segment("unattributed", unattributed, gt`No attributable usage`, {
              backgroundImage: UNATTRIBUTED_FILL,
            })}
          </div>
        ) : null}
      </div>
      <div className="flex gap-1.5 text-2xs text-muted-foreground">
        {groups.map((group) => (
          <div
            key={group.provider}
            className={cn(
              "min-w-0 truncate border-t border-border pt-1 transition-colors",
              activeProvider === group.provider && "border-foreground/40 text-foreground",
            )}
            style={{ flex: `${group.value} 1 0` }}
          >
            {group.value / total >= 0.08 ? (
              <>
                {PROVIDER_PRESENTATION[group.provider].label}{" "}
                <span className="font-medium text-foreground tabular-nums">
                  {share(group.value)}
                </span>
              </>
            ) : null}
          </div>
        ))}
        {unattributed > 0 ? (
          <div className="border-t border-border" style={{ flex: `${unattributed} 1 0` }} />
        ) : null}
      </div>
    </div>
  );
}
