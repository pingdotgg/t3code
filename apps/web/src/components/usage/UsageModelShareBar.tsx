import type { UsageProviderKind } from "@t3tools/contracts";
import { formatPercent } from "@t3tools/shared/usageFormat";
import type { usageModelShares } from "@t3tools/shared/usageMerge";
import { useLocale } from "gt-react";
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

/** Pointer-only overview; the model table below carries every figure. `activeKey` may name a model or a whole section. */
export function UsageModelShareBar({
  groups,
  groupByProvider,
  format,
  activeKey,
  onActiveKeyChange,
}: {
  readonly groups: ModelShareGroups;
  readonly groupByProvider: boolean;
  readonly format: (value: number) => string;
  readonly activeKey: string | null;
  readonly onActiveKeyChange: (key: string | null) => void;
}) {
  const locale = useLocale();
  const total = groups.reduce((sum, group) => sum + group.value, 0);
  if (total <= 0) return null;
  const share = (value: number) => formatPercent(value / total, undefined, locale);
  const colored = groups.map((group) => ({
    ...group,
    models: group.models.map((model) => ({
      ...model,
      color: modelShareColor(PROVIDER_PRESENTATION[group.provider].color, model.shade),
    })),
  }));
  const sections = groupByProvider
    ? colored.map((group) => ({
        key: group.provider,
        label: PROVIDER_PRESENTATION[group.provider].label,
        value: group.value,
        models: group.models,
      }))
    : colored
        .flatMap((group) => group.models)
        .sort((left, right) => right.value - left.value)
        .map((model) => ({
          key: model.key,
          label: model.model,
          value: model.value,
          models: [model],
        }));
  const activeSection = sections.find(
    (section) =>
      section.key === activeKey || section.models.some((model) => model.key === activeKey),
  )?.key;
  const segment = (
    key: string,
    sectionKey: string,
    value: number,
    label: string,
    style: CSSProperties,
  ) => (
    <SharedTooltipTrigger
      key={key}
      render={
        <div
          className={cn(
            "h-full min-w-1 rounded-xs transition-opacity",
            activeKey !== null && activeKey !== key && activeKey !== sectionKey && "opacity-30",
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
  const gap = groupByProvider ? "gap-1.5" : "gap-0.5";
  return (
    <div aria-hidden className="flex flex-col gap-1.5 pb-2">
      <div
        className={cn(
          "flex h-2.5 [&>*:first-child>*:first-child]:rounded-l-full [&>*:last-child>*:last-child]:rounded-r-full",
          gap,
        )}
      >
        {sections.map((section) => (
          <div
            key={section.key}
            className="flex h-full min-w-0 gap-0.5"
            style={{ flex: `${section.value} 1 0` }}
          >
            {section.models.map((model) =>
              segment(model.key, section.key, model.value, model.model, {
                backgroundColor: model.color,
              }),
            )}
          </div>
        ))}
      </div>
      <div className={cn("flex text-2xs text-muted-foreground", gap)}>
        {sections.map((section) => (
          <div
            key={section.key}
            className={cn(
              "flex min-w-0 gap-1 border-t border-border pt-1 transition-colors",
              activeSection === section.key && "border-foreground/40 text-foreground",
            )}
            style={{ flex: `${section.value} 1 0` }}
          >
            {section.value / total >= 0.08 ? (
              <>
                <span className="min-w-0 truncate">{section.label}</span>
                <span className="shrink-0 font-medium text-foreground tabular-nums">
                  {share(section.value)}
                </span>
              </>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}
