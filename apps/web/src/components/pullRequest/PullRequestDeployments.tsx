import type { PullRequestDeployment, ScopedThreadRef } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { CircleDotIcon, ExternalLinkIcon } from "lucide-react";
import { useOpenLink } from "~/browser/useOpenLink";
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ScrollArea } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { pullRequestCheckStatusLabel, PullRequestCheckStatusIcon } from "./pullRequestPresentation";

function DeploymentLink({
  deployment,
  threadRef,
  showHost = false,
}: {
  deployment: PullRequestDeployment;
  threadRef: ScopedThreadRef | null;
  showHost?: boolean;
}) {
  const openLink = useOpenLink(threadRef);
  const resolve = useMessages();
  const url = deployment.url;
  if (url === null) return null;
  const status =
    deployment.state === "success"
      ? "success"
      : deployment.state === "failure" || deployment.state === "error"
        ? "failure"
        : deployment.state === "inactive" || deployment.state === "unknown"
          ? "neutral"
          : "pending";
  const statusLabel = pullRequestCheckStatusLabel({ status, url: null }, resolve);
  return (
    <SharedTooltipTrigger
      label={`${statusLabel} · ${url}`}
      render={
        <a
          aria-label={`${deployment.environment}: ${statusLabel}`}
          href={url}
          target="_blank"
          rel="noreferrer"
          className={cn(
            "inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-sm text-foreground hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2",
            showHost && "w-full px-2 py-1.5 hover:bg-accent",
          )}
          onClick={(event) => {
            event.preventDefault();
            void openLink(url, { event }).catch((error: unknown) => {
              console.error(error);
              toastManager.add({ type: "error", title: m(msg("Unable to open link")) });
            });
          }}
        />
      }
    >
      {status === "pending" ? (
        <CircleDotIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
      ) : (
        <PullRequestCheckStatusIcon status={status} />
      )}
      <span className={cn("min-w-0", showHost && "flex-1")}>
        <span className="block truncate">{deployment.environment}</span>
        {showHost ? (
          <span className="block truncate text-muted-foreground">
            {URL.canParse(url) ? new URL(url).host : url}
          </span>
        ) : null}
      </span>
      <ExternalLinkIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
    </SharedTooltipTrigger>
  );
}

export function PullRequestDeployments({
  deployments,
  threadRef,
}: {
  deployments: ReadonlyArray<PullRequestDeployment>;
  threadRef: ScopedThreadRef | null;
}) {
  const gt = useGT();
  const linkedDeployments = deployments.filter((deployment) => deployment.url !== null);
  const remaining = linkedDeployments.slice(2);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      {linkedDeployments.slice(0, 2).map((deployment) => (
        <DeploymentLink
          key={deployment.environment}
          deployment={deployment}
          threadRef={threadRef}
        />
      ))}
      {remaining.length > 0 ? (
        <Popover>
          <PopoverTrigger
            aria-label={gt`More deployments`}
            render={<Button variant="ghost-muted" size="xs" />}
          >
            {gt`+${{ count: remaining.length }} more`}
          </PopoverTrigger>
          <PopoverPopup
            align="start"
            width="md"
            padding="compact"
            aria-label={gt`More deployments`}
          >
            <ScrollArea className="-me-3 w-auto max-h-64">
              <ul className="space-y-0.5 pe-3 text-xs">
                {remaining.map((deployment) => (
                  <li key={deployment.environment}>
                    <DeploymentLink deployment={deployment} threadRef={threadRef} showHost />
                  </li>
                ))}
              </ul>
            </ScrollArea>
          </PopoverPopup>
        </Popover>
      ) : null}
    </div>
  );
}
