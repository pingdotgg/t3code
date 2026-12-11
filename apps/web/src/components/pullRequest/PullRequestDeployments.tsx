import type { PullRequestDeployment, ScopedThreadRef } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";
import { CircleDotIcon } from "lucide-react";
import { useOpenLink } from "~/browser/useOpenLink";
import { m } from "~/i18n/messages";
import { Button } from "../ui/button";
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
    <div className="flex flex-wrap items-center gap-1 px-4 pb-2">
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
        return (
          <Button
            key={deployment.environment}
            title={pullRequestCheckStatusLabel({ status, url: null }, resolve)}
            aria-label={`${deployment.environment}: ${pullRequestCheckStatusLabel({ status, url: null }, resolve)}`}
            variant="outline"
            size="xs"
            render={<a href={url} target="_blank" rel="noreferrer" />}
            onClick={(event) => {
              event.preventDefault();
              void openLink(url, { event }).catch((error: unknown) => {
                console.error(error);
                toastManager.add({ type: "error", title: m(msg("Unable to open link")) });
              });
            }}
          >
            {status === "pending" ? (
              <CircleDotIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
            ) : (
              <PullRequestCheckStatusIcon status={status} />
            )}
            {deployment.environment}
          </Button>
        );
      })}
    </div>
  );
}
