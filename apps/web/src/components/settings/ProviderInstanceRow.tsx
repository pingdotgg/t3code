import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useMessages } from "gt-react";
import { ArrowUpCircleIcon, InfoIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import {
  type ProjectOverrideControl,
  providerInstanceView,
  ProviderTitleIcon,
} from "./ProviderInstanceParts";

/** A link can open a provider whose row is scrolled out of the list. Leaves the page where it is. */
function scrollIntoList(row: HTMLElement | null) {
  const list = row?.closest<HTMLElement>("[data-slot=scroll-area-viewport]");
  if (!row || !list) return;
  const bounds = list.getBoundingClientRect();
  const { left, right, top, bottom } = row.getBoundingClientRect();
  if (left < bounds.left || right > bounds.right) list.scrollLeft += left - bounds.left - 24;
  if (top < bounds.top || bottom > bounds.bottom) list.scrollTop += top - bounds.top - 24;
}

const DOT_CLASS_NAMES = {
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-destructive",
  muted: "bg-muted-foreground/50",
} as const;

/** A provider beside the open one: its version, and whether it is signed in and working. */
export function ProviderInstanceRow({
  instance,
  detail,
  provider,
  projectOverride,
  isUpdateDispatching,
  selected,
  onSelect,
}: {
  readonly instance: ProviderInstanceConfig;
  readonly detail?: string | undefined;
  readonly provider: ServerProvider | undefined;
  readonly projectOverride: Pick<ProjectOverrideControl, "effectiveEnabled" | "mixed"> | undefined;
  readonly isUpdateDispatching: boolean;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const m = useMessages();
  const { name, enabled, tone, summary, version, versionLabel, hasCompatibilityWarning } =
    providerInstanceView({ instance, provider, projectOverride, isUpdateDispatching }, m);
  // Next to a green dot, the plan alone says it is signed in.
  const plan = version.progress === null ? summary.account : undefined;
  const versionWarning = version.problem !== null || hasCompatibilityWarning;
  const versionNotice = version.problem ?? version.advisory?.title;
  const VersionIcon =
    version.problem === null && version.advisory?.checkFailed ? InfoIcon : ArrowUpCircleIcon;

  return (
    <button
      ref={selected ? scrollIntoList : undefined}
      type="button"
      aria-current={selected ? "true" : undefined}
      onClick={onSelect}
      className={cn(
        "flex w-56 shrink-0 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @min-[48rem]/providers:w-full",
        selected
          ? "bg-foreground/[0.08] forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
          : "hover:bg-foreground/[0.04]",
      )}
    >
      {/* As wide as an icon with its initials badge, so every name starts at the same place. */}
      <span className={cn("flex w-8 shrink-0 justify-center", !enabled && "opacity-50")}>
        <ProviderTitleIcon instance={instance} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span
            dir="auto"
            className={cn(
              "min-w-0 truncate text-sm font-medium",
              enabled ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {name}
          </span>
          {versionLabel ? (
            <span className="max-w-24 shrink-0 truncate text-xs text-muted-foreground tabular-nums">
              {versionLabel}
            </span>
          ) : null}
          {versionNotice ? (
            <>
              <VersionIcon
                aria-hidden
                className={cn(
                  "size-3.5 shrink-0 self-center",
                  versionWarning ? "text-warning" : "text-muted-foreground",
                )}
              />
              <span className="sr-only">{versionNotice}</span>
            </>
          ) : null}
        </span>
        {detail ? (
          <span className="block truncate text-xs text-muted-foreground">{detail}</span>
        ) : null}
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <span
            aria-hidden
            className={cn("size-1.5 shrink-0 rounded-full", DOT_CLASS_NAMES[tone])}
          />
          {plan ? (
            <>
              <span aria-hidden className="min-w-0 truncate">
                {plan}
              </span>
              <span className="sr-only">{summary.headline}</span>
            </>
          ) : (
            <span className="min-w-0 truncate">{version.progress ?? summary.headline}</span>
          )}
        </span>
      </span>
    </button>
  );
}
