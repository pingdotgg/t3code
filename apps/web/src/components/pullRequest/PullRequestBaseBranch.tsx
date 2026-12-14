import { useUiTranslation } from "~/hooks/useUiTranslation";
import type { PullRequestUpdateMethod } from "@t3tools/contracts";
import { TriangleAlertIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";
import { isSensitiveBranchName } from "~/privacy/privacyMode";
import { Button } from "../ui/button";
import { MiddleTruncate } from "../ui/middle-truncate";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { PullRequestGlyph } from "./pullRequestIcons";

interface BaseFreshness {
  readonly behindBy: number | null;
  readonly methods: ReadonlyArray<PullRequestUpdateMethod>;
}

function PullRequestBaseFreshnessWarning({
  baseBranch,
  freshness,
  pending,
  onUpdate,
  hidden,
  iconClassName,
  className,
  children,
}: {
  readonly baseBranch: string;
  readonly freshness: BaseFreshness;
  readonly pending: boolean;
  readonly onUpdate: (method: PullRequestUpdateMethod) => void;
  readonly hidden: boolean;
  readonly iconClassName?: string | undefined;
  readonly className?: string;
  readonly children?: ReactNode;
}) {
  const t = useUiTranslation();
  const countFormat = new Intl.NumberFormat(useFormattingLocale());
  const [open, setOpen] = useState(false);
  if (hidden && open) setOpen(false);
  const summary =
    freshness.behindBy === null
      ? t("This branch is out-of-date with {branch}.", { branch: baseBranch })
      : t(
          freshness.behindBy === 1
            ? "This branch is out-of-date with {branch} by {count} commit."
            : "This branch is out-of-date with {branch} by {count} commits.",
          { branch: baseBranch, count: countFormat.format(freshness.behindBy) },
        );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        openOnHover
        delay={0}
        closeDelay={120}
        render={
          <button
            type="button"
            aria-label={summary}
            className={cn(
              "inline-flex min-w-0 shrink-0 cursor-help items-center gap-1 rounded-sm text-warning-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              className,
            )}
          />
        }
      >
        {children}
        <TriangleAlertIcon aria-hidden className={cn("size-3.5 shrink-0", iconClassName)} />
      </PopoverTrigger>
      <PopoverPopup align="start" side="bottom" className="max-w-80" padding="compact">
        <p className="text-xs text-foreground">{summary}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {t("Changes can be cleanly merged.")}
        </p>
        {freshness.methods.length > 0 ? (
          <span className="mt-2 flex flex-wrap items-center gap-1.5">
            {freshness.methods.map((method) => (
              <Button
                key={method}
                size="xs"
                variant="outline"
                disabled={pending}
                onClick={() => onUpdate(method)}
              >
                <PullRequestGlyph.merged aria-hidden className="size-3" />
                {method === "rebase" ? t("Update with rebase") : t("Update branch")}
              </Button>
            ))}
          </span>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}

/** The base branch, warning when the pull request has fallen behind it. */
export function PullRequestBaseBranch({
  baseBranch,
  freshness,
  stacked,
  pending,
  onUpdate,
  hidden = false,
  iconClassName,
}: {
  readonly baseBranch: string;
  readonly freshness: BaseFreshness | null;
  readonly stacked: boolean;
  readonly pending: boolean;
  readonly onUpdate: (method: PullRequestUpdateMethod) => void;
  readonly hidden?: boolean;
  readonly iconClassName?: string;
}) {
  const t = useUiTranslation();
  const sensitiveBase = isSensitiveBranchName(baseBranch);
  const label = (
    <>
      {stacked ? (
        <PullRequestGlyph.stack
          aria-label={t("Stacked pull request")}
          className="size-3 shrink-0"
        />
      ) : null}
      <code className="flex min-w-0">
        <MiddleTruncate
          data-privacy={sensitiveBase ? "title" : undefined}
          value={baseBranch}
          showTitle={false}
        />
      </code>
    </>
  );
  if (freshness) {
    return (
      <PullRequestBaseFreshnessWarning
        baseBranch={baseBranch}
        freshness={freshness}
        pending={pending}
        onUpdate={onUpdate}
        hidden={hidden}
        iconClassName={iconClassName}
        className="max-w-[40%]"
      >
        {label}
      </PullRequestBaseFreshnessWarning>
    );
  }
  return (
    <SharedTooltipTrigger
      render={
        <span className="inline-flex min-w-0 max-w-[40%] shrink-0 items-center gap-1">{label}</span>
      }
      label={
        sensitiveBase ? (
          <span data-privacy="title">
            {stacked ? t("Stacked on {branch}", { branch: baseBranch }) : baseBranch}
          </span>
        ) : stacked ? (
          t("Stacked on {branch}", { branch: baseBranch })
        ) : (
          baseBranch
        )
      }
      side="top"
    />
  );
}
