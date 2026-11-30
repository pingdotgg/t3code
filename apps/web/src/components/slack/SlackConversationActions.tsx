import type {
  EnvironmentId,
  SlackConversationRef,
  SlackConversationSummary,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";

import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SlackMentionButton } from "./mention/SlackMentionButton";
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

export function SlackConversationActions({
  environmentId,
  conversation,
  summary,
  permalink,
  readable,
  placement,
}: SlackConversationActionsProps) {
  const gt = useGT();
  const href = permalink === null ? null : safeLinkUrl(permalink);
  if (!readable && href === null) return null;
  const link = href === null ? null : <a href={href} target="_blank" rel="noopener noreferrer" />;
  const mention = readable ? (
    <SlackMentionButton
      environmentId={environmentId}
      conversation={conversation}
      summary={summary}
      permalink={href}
      variant={placement === "row" ? "icon" : "filled"}
    />
  ) : null;

  if (placement === "row") {
    return (
      <>
        {mention}
        {link === null ? null : (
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
        )}
      </>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      {mention}
      {link === null ? null : (
        <Button size="sm" variant="outline" render={link}>
          <ExternalLinkIcon aria-hidden />
          {gt("Open in Slack")}
        </Button>
      )}
    </div>
  );
}
