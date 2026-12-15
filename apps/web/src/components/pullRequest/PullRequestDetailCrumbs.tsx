import type { UiTranslator } from "@t3tools/shared/uiLocale";
import { useUiTranslation } from "~/hooks/useUiTranslation";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { ArrowLeftIcon, ExternalLinkIcon } from "lucide-react";
import type { MouseEvent as ReactMouseEvent } from "react";

import { useOpenLink } from "~/browser/useOpenLink";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { openOnHostLabel, showPullRequestLinkContextMenu } from "./pullRequestLinkContextMenu";

interface CrumbsPullRequest {
  readonly url: string;
  readonly provider: string;
  readonly number: number;
  readonly repository: string;
  readonly title: string;
}

const openNumberContextMenu = (
  event: ReactMouseEvent,
  detail: CrumbsPullRequest,
  t: UiTranslator,
): void => {
  event.preventDefault();
  event.stopPropagation();
  void showPullRequestLinkContextMenu({
    t,
    url: detail.url,
    openLabel: openOnHostLabel(sourceControlClients.get(detail.provider), t),
    position: { x: event.clientX, y: event.clientY },
    source: contextMenuSourceOf(event),
  });
};

const ROW_CLASS_NAME =
  "col-start-1 row-start-1 flex min-w-0 items-center gap-1 text-sm text-muted-foreground transition-[opacity,transform] ease-out motion-reduce:transform-none motion-reduce:transition-none sm:text-xs";

function BackButton({ onBack, focusable }: { onBack: () => void; focusable: boolean }) {
  const t = useUiTranslation();
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-micro"
          variant="ghost-muted"
          {...(focusable ? {} : { tabIndex: -1 })}
          onClick={onBack}
          className="-ml-1.5"
          aria-label={t("Back to this thread's pull requests")}
        >
          <ArrowLeftIcon aria-hidden className="size-3.5" />
        </Button>
      }
      label={t("Back to pull requests")}
      side="top"
    />
  );
}

function NumberLink({
  detail,
  threadRef,
  toneClassName,
  openOnHostText,
  focusable,
}: {
  detail: CrumbsPullRequest;
  threadRef: ScopedThreadRef | null;
  toneClassName: string;
  openOnHostText: string;
  focusable: boolean;
}) {
  const t = useUiTranslation();
  const openLink = useOpenLink(threadRef);
  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          {...(focusable ? {} : { tabIndex: -1 })}
          onClick={(event) => void openLink(detail.url, { event }).catch(console.error)}
          onAuxClick={(event) => {
            if (event.button === 1) void openLink(detail.url, { event }).catch(console.error);
          }}
          onContextMenu={(event) => openNumberContextMenu(event, detail, t)}
          className={cn(
            "inline-flex shrink-0 cursor-pointer items-center gap-0.5 font-medium underline-offset-2 hover:underline",
            toneClassName,
          )}
          aria-label={t("Open {term} #{number} on host", {
            term: t(sourceControlClients.get(detail.provider).changeRequest.singular),
            number: detail.number,
          })}
        >
          <span data-privacy="title">#{detail.number}</span>
          <ExternalLinkIcon aria-hidden className="size-2.5" />
        </button>
      }
      label={openOnHostText}
      side="top"
    />
  );
}

/**
 * The repository and number above the title, swapped for the number and title once the reader has
 * scrolled the title away.
 */
export function PullRequestDetailCrumbs({
  detail,
  threadRef,
  toneClassName,
  condensed,
  repositoryUrl,
  openOnHostText,
  onBack,
}: {
  detail: CrumbsPullRequest | null;
  threadRef: ScopedThreadRef | null;
  toneClassName: string | null;
  condensed: boolean;
  repositoryUrl: string | null;
  openOnHostText: string;
  onBack: (() => void) | undefined;
}) {
  const t = useUiTranslation();
  const openLink = useOpenLink(threadRef);
  const ready = detail !== null && toneClassName !== null;
  return (
    <div className="pl-4 grid h-7 min-w-0 items-center overflow-hidden">
      <div
        aria-hidden={condensed}
        inert={condensed}
        data-workspace-scroll-swap
        className={cn(
          ROW_CLASS_NAME,
          condensed
            ? "pointer-events-none -translate-y-1 opacity-0 duration-100"
            : "translate-y-0 opacity-100 delay-50 duration-150",
        )}
      >
        {ready ? (
          <>
            {onBack ? <BackButton onBack={onBack} focusable /> : null}
            <SharedTooltipTrigger
              render={
                repositoryUrl ? (
                  <button
                    type="button"
                    onClick={(event) =>
                      void openLink(repositoryUrl, { event }).catch(console.error)
                    }
                    onAuxClick={(event) => {
                      if (event.button === 1)
                        void openLink(repositoryUrl, { event }).catch(console.error);
                    }}
                    className="min-w-0 cursor-pointer truncate text-left font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                  >
                    <span data-privacy="project">{detail.repository}</span>
                  </button>
                ) : (
                  <span
                    data-privacy="project"
                    className="min-w-0 truncate font-medium text-muted-foreground"
                  >
                    {detail.repository}
                  </span>
                )
              }
              label={
                <span data-privacy="project">
                  {repositoryUrl
                    ? t("Open {repository} repository", { repository: detail.repository })
                    : detail.repository}
                </span>
              }
              side="top"
            />
            <NumberLink
              detail={detail}
              threadRef={threadRef}
              toneClassName={toneClassName}
              openOnHostText={openOnHostText}
              focusable
            />
          </>
        ) : null}
      </div>
      <div
        aria-hidden={!condensed}
        inert={!condensed}
        data-workspace-scroll-swap
        className={cn(
          ROW_CLASS_NAME,
          condensed
            ? "translate-y-0 opacity-100 delay-50 duration-150"
            : "pointer-events-none translate-y-1 opacity-0 duration-100",
        )}
      >
        {ready ? (
          <>
            {onBack ? <BackButton onBack={onBack} focusable={condensed} /> : null}
            <NumberLink
              detail={detail}
              threadRef={threadRef}
              toneClassName={toneClassName}
              openOnHostText={openOnHostText}
              focusable={condensed}
            />
            <SharedTooltipTrigger
              render={
                <span
                  data-privacy="title"
                  className="min-w-0 truncate font-medium text-foreground"
                  dir={textDirection(detail.title)}
                >
                  {detail.title}
                </span>
              }
              label={<span data-privacy="title">{detail.title}</span>}
            />
          </>
        ) : null}
      </div>
    </div>
  );
}
