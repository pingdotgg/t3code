import type { PullRequestDeployment, ScopedThreadRef } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";
import { CircleDotIcon, ExternalLinkIcon } from "lucide-react";
import { useOpenLink } from "~/browser/useOpenLink";
import { m } from "~/i18n/messages";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { pullRequestCheckStatusLabel, PullRequestCheckStatusIcon } from "./pullRequestPresentation";

export function PullRequestDeployments({
  deployments,
  threadRef,
}: {
  deployments: ReadonlyArray<PullRequestDeployment>;
  threadRef: ScopedThreadRef | null;
}) {
  const openLink = useOpenLink(threadRef);
  const resolve = useMessages();
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      {deployments.flatMap((deployment) => {
        const url = deployment.url;
        if (url === null) return [];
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
            key={deployment.environment}
            label={`${statusLabel} · ${url}`}
            render={
              <a
                aria-label={`${deployment.environment}: ${statusLabel}`}
                href={url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-sm text-foreground hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2"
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
            <span className="truncate">{deployment.environment}</span>
            <ExternalLinkIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
          </SharedTooltipTrigger>
        );
      })}
    </div>
  );
}
