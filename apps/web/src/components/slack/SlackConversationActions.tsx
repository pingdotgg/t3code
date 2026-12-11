import type {
  EnvironmentId,
  SlackConversationRef,
  SlackConversationSummary,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ExternalLinkIcon, LinkIcon, MailIcon, MoreHorizontalIcon } from "lucide-react";
import type { ReactElement } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";

import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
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
  /** Header only: adds Mark as unread to the More menu. */
  readonly onMarkUnread?: (() => void) | undefined;
}

function OpenInSlackIcon({ label, link }: { label: string; link: ReactElement }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={<Button size="icon-xs" variant="ghost-muted" aria-label={label} render={link} />}
      >
        <ExternalLinkIcon aria-hidden className="size-3.5" />
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

function MoreMenu({
  href,
  onMarkUnread,
}: {
  href: string | null;
  onMarkUnread: (() => void) | undefined;
}) {
  const gt = useGT();
  const { copyToClipboard } = useCopyToClipboard({
    onCopy: () => toastManager.add({ type: "success", title: gt("Link copied") }),
  });
  if (href === null && onMarkUnread === undefined) return null;
  const label = gt("More actions");
  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={<Button size="icon-xs" variant="ghost-muted" aria-label={label} />}
            >
              <MoreHorizontalIcon aria-hidden className="size-3.5" />
            </MenuTrigger>
          }
        />
        <TooltipPopup>{label}</TooltipPopup>
      </Tooltip>
      <MenuPopup align="end" side="bottom">
        {onMarkUnread === undefined ? null : (
          <MenuItem onClick={onMarkUnread}>
            <MailIcon aria-hidden />
            {gt("Mark as unread")}
          </MenuItem>
        )}
        {href === null ? null : (
          <MenuItem onClick={() => copyToClipboard(href, undefined)}>
            <LinkIcon aria-hidden />
            {gt("Copy link")}
          </MenuItem>
        )}
      </MenuPopup>
    </Menu>
  );
}

export function SlackConversationActions({
  environmentId,
  conversation,
  summary,
  permalink,
  readable,
  placement,
  onMarkUnread,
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
      variant={placement === "footer" ? "filled" : "icon"}
    />
  ) : null;

  if (placement === "row") {
    return (
      <>
        {mention}
        {link === null ? null : <OpenInSlackIcon label={gt("Open in Slack")} link={link} />}
      </>
    );
  }

  if (placement === "header") {
    return (
      <div className="flex items-center gap-0.5">
        {mention}
        {link === null ? null : <OpenInSlackIcon label={gt("Open in Slack")} link={link} />}
        {readable ? <MoreMenu href={href} onMarkUnread={onMarkUnread} /> : null}
      </div>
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
