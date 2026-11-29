import type {
  EnvironmentId,
  SlackConversationRef,
  SlackConversationSummary,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";

import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { safeLinkUrl } from "./slackMrkdwn";

export type SlackConversationActionsPlacement = "header" | "footer" | "row";

interface SlackConversationActionsProps {
  readonly environmentId: EnvironmentId;
  readonly conversation: SlackConversationRef;
  readonly summary: SlackConversationSummary;
  /** Null hides Open in Slack: the link is unknown. */
  readonly permalink: string | null;
  /** An unreadable conversation offers only Open in Slack, in every placement. */
  readonly readable: boolean;
  readonly placement: SlackConversationActionsPlacement;
}

export function SlackConversationActions({ permalink, placement }: SlackConversationActionsProps) {
  const gt = useGT();
  const href = permalink === null ? null : safeLinkUrl(permalink);
  if (href === null) return null;
  const link = <a href={href} target="_blank" rel="noopener noreferrer" />;

  if (placement === "row") {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt("Open in Slack")}
              render={link}
            />
          }
        >
          <ExternalLinkIcon aria-hidden className="size-3.5" />
        </TooltipTrigger>
        <TooltipPopup>{gt("Open in Slack")}</TooltipPopup>
      </Tooltip>
    );
  }

  return (
    <div className="flex items-center gap-2">
      <Button size="sm" variant="outline" render={link}>
        <ExternalLinkIcon aria-hidden />
        {gt("Open in Slack")}
      </Button>
    </div>
  );
}
