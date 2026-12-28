import {
  teamRelayConversationKey,
  type TeamRelayAttachment,
  type TeamRelayChatOverview,
  type TeamRelayForward,
} from "@t3tools/contracts/teamRelayChat";
import { useNavigate } from "@tanstack/react-router";
import { plural, part, useGT } from "gt-react";
import { ForwardIcon } from "lucide-react";
import type { ReactElement } from "react";

import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { TeamRelayAttachments } from "./TeamRelayAttachments";
import { TeamRelayAvatar } from "./TeamRelayAvatar";
import type { TeamRelayMessageHandlers } from "./TeamRelayMessageRow";
import { RELAY_MESSAGE_TEXT } from "./TeamRelayMessageParts";
import { displayName } from "./teamRelayChat.logic";
import { forwardOriginGroup } from "./teamRelayForward.logic";

const RELAY_MARKDOWN = { userMessage: true, githubEmoji: true };

/**
 * A forward's quote of the original: who wrote it and when, its text and files. Viewers who can
 * read the original's conversation also get a link to it; everyone else sees no link.
 */
export function TeamRelayForwardCard({
  forward,
  attachments,
  overview,
  handlers,
}: {
  readonly forward: TeamRelayForward;
  /** The forward's own files: the original's, shared again to this conversation. */
  readonly attachments: ReadonlyArray<TeamRelayAttachment>;
  readonly overview: TeamRelayChatOverview;
  readonly handlers: Pick<
    TeamRelayMessageHandlers,
    "onDownload" | "imagePreviews" | "renderPerson"
  >;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const name = displayName(forward.author, overview.people);
  const time = new Date(forward.createdAt * 1000);
  const when = time.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  const origin = forwardOriginGroup(forward, overview);
  const source =
    forward.source._tag === "dm"
      ? gt`in a direct message`
      : forward.source._tag === "channel"
        ? gt`in #${{ channel: forward.source.name }}`
        : null;
  const omitted = forward.omittedAttachments ?? 0;
  const person = (children: ReactElement) =>
    handlers.renderPerson ? handlers.renderPerson(forward.author, children) : children;
  return (
    <figure
      data-relay-forward=""
      aria-label={gt`Forwarded message from ${{ name }}`}
      className="mt-1 grid max-w-3xl gap-1 border-input border-s-4 ps-3"
    >
      <figcaption className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs">
        <SharedTooltipTrigger
          variant="inverted"
          align="start"
          label={gt`A copy from when it was forwarded. Later edits to the original don't show here.`}
          render={
            <span
              tabIndex={0}
              className="inline-flex items-center gap-1 rounded-sm text-messaging-muted outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            />
          }
        >
          <ForwardIcon aria-hidden className="size-3" />
          {gt`Forwarded`}
        </SharedTooltipTrigger>
      </figcaption>
      <div className="flex min-w-0 items-center gap-1.5">
        {person(
          <TeamRelayAvatar
            pubkey={forward.author}
            people={overview.people}
            size={20}
            className="size-5"
          />,
        )}
        {person(<span className="truncate font-bold text-foreground text-sm">{name}</span>)}
        <time className="shrink-0 text-messaging-muted text-xs" dateTime={time.toISOString()}>
          {when}
        </time>
        {source ? <span className="truncate text-messaging-muted text-xs">{source}</span> : null}
      </div>
      {forward.content.trim() === "" ? null : (
        <ChatMarkdown
          text={forward.content}
          cwd={undefined}
          lineBreaks
          parseRawHtml={false}
          renderInsights={false}
          extensions={RELAY_MARKDOWN}
          className={`min-w-0 break-words ${RELAY_MESSAGE_TEXT}`}
        />
      )}
      {attachments.length > 0 ? (
        <TeamRelayAttachments
          attachments={attachments}
          onDownload={handlers.onDownload}
          previews={handlers.imagePreviews}
        />
      ) : null}
      {omitted > 0 ? (
        <p className="text-messaging-muted text-xs italic">
          {gt`${plural(
            { count: omitted },
            {
              one: part`${{ count: omitted }} file couldn't be shared here and isn't included.`,
              other: part`${{ count: omitted }} files couldn't be shared here and aren't included.`,
            },
          )}`}
        </p>
      ) : null}
      {origin !== null ? (
        <div>
          <Button
            size="xs"
            variant="link"
            onClick={() =>
              void navigate({
                to: "/messaging/chat",
                search: {
                  c: teamRelayConversationKey({ _tag: "group", groupId: origin }),
                  m: forward.id,
                },
              })
            }
          >
            {gt`Open original`}
          </Button>
        </div>
      ) : null}
    </figure>
  );
}
