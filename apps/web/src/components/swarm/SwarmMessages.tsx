import {
  reachesEveryone,
  SWARM_USER,
  swarmEvent,
  swarmFailure,
  swarmLook,
  swarmMember,
  swarmMessagePreview,
  swarmRecipients,
} from "@t3tools/client-runtime/swarm";
import type {
  EnvironmentId,
  ScopedThreadRef,
  SwarmDetails,
  SwarmMessage,
  SwarmPeer,
} from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import { T, useGT, Var } from "gt-react";
import { GitCommitHorizontalIcon, UserIcon } from "lucide-react";
import { Fragment, useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { formatFullTimestamp, formatShortTimestamp } from "~/timestampFormat";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Button, InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SwarmAvatar } from "./SwarmAvatar";
import { SwarmImage } from "./SwarmImage";
import { SwarmMarkdown, SwarmMemberLink, SwarmPlainText } from "./SwarmText";
import { joinedWith, useModelLabel, useSwarmModel } from "./useSwarmModel";
import type { SwarmHistory } from "./useSwarmMessages";

function MessageTime({ createdAt }: { createdAt: string }) {
  const format = useClientSettings((settings) => settings.timestampFormat);
  return (
    <SharedTooltipTrigger
      label={formatFullTimestamp(createdAt, format)}
      render={
        <time
          dateTime={createdAt}
          className="ms-auto shrink-0 text-xs text-secondary-label tabular-nums"
        />
      }
    >
      {formatShortTimestamp(createdAt, format)}
    </SharedTooltipTrigger>
  );
}

function EventRow({
  message,
  details,
  threadRef,
}: {
  message: SwarmMessage;
  details: SwarmDetails;
  threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const event = swarmEvent(message);
  const joined =
    event.type === "joined" ? details.peers.find((peer) => peer.name === event.name) : undefined;
  const joinedModel = useModelLabel(
    joined?.environmentId ?? threadRef.environmentId,
    joined ? joinedWith(joined) : null,
  );
  const text = () => {
    switch (event.type) {
      case "joined":
        return gt`${{ name: event.name }} joined, running ${{ model: joinedModel?.model ?? formatModelSlugName(event.model) }}`;
      case "stopped":
        return gt`${{ name: event.name }} was stopped`;
      case "ended":
        return gt`The swarm ended`;
      case "quiet":
        return event.name === null
          ? gt`No agent has been working for ${{ minutes: event.minutes }} min, so the coordinator was told`
          : gt`${{ name: event.name }} has been silent for ${{ minutes: event.minutes }} min, so the coordinator was told`;
      case "other":
        return event.text;
    }
  };
  return (
    <li className="flex items-baseline gap-2 py-1.5 pr-3 pl-12 text-secondary-label">
      <span className="min-w-0 wrap-anywhere">{text()}</span>
      <MessageTime createdAt={message.createdAt} />
    </li>
  );
}

function Attachments({
  message,
  details,
  environmentId,
}: {
  message: SwarmMessage;
  details: SwarmDetails;
  environmentId: EnvironmentId;
}) {
  const gt = useGT();
  if (!message.attachments?.length) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
      {Array.from(message.attachments.entries(), ([index, file]) =>
        "commit" in file ? (
          <span
            key={index}
            aria-label={gt`Commit`}
            className="inline-flex min-w-0 items-center gap-1.5"
          >
            <GitCommitHorizontalIcon aria-hidden className="size-4 shrink-0 text-icon-muted" />
            <code className="font-mono text-xs wrap-anywhere select-text">
              {file.commit.slice(0, 10)}
            </code>
          </span>
        ) : "pr" in file ? (
          <a
            key={index}
            href={file.pr}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-w-0 items-center gap-1.5 text-info-foreground hover:underline"
          >
            <PullRequestGlyph.pullRequest aria-hidden className="size-4 shrink-0" />
            <span className="wrap-anywhere">{file.pr.replace(/^https?:\/\/(?:www\.)?/, "")}</span>
          </a>
        ) : (
          <SwarmImage
            key={index}
            details={details}
            environmentId={environmentId}
            author={message.author}
            image={file.image}
          />
        ),
      )}
    </div>
  );
}

function AuthorModel({ member, peer }: { member: ScopedThreadRef; peer: SwarmPeer | undefined }) {
  const label = useSwarmModel(member, peer);
  return label && <span className="text-xs text-secondary-label">{label.model}</span>;
}

function MessageRow({
  message,
  details,
  threadRef,
}: {
  message: SwarmMessage;
  details: SwarmDetails;
  threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const failure = message.kind === "error" ? swarmFailure(message) : null;
  const author = failure?.name ?? message.author;
  const peer = details.peers.find((candidate) => candidate.name === author);
  const member = swarmMember(details, threadRef.environmentId, author);
  const recipients = swarmRecipients(message);
  const scope = { details, threadRef };
  const recipientLinks = recipients.map((name, index) => (
    <Fragment key={name}>
      {index === 0 ? null : ", "}
      <SwarmMemberLink {...scope} name={name}>
        {name === SWARM_USER ? gt({ context: "message recipient" })`you` : name}
      </SwarmMemberLink>
    </Fragment>
  ));
  const text = failure?.error ?? message.text;
  const preview = swarmMessagePreview(text);
  return (
    <li className="flex gap-3 py-2.5 pr-3 pl-3">
      {author === SWARM_USER ? (
        <UserIcon aria-hidden className="size-6 shrink-0 text-icon-muted" />
      ) : (
        <SwarmAvatar look={swarmLook(details.peers, author)} size="small" />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-1.5">
            <SwarmMemberLink {...scope} name={author} className="font-medium">
              {author === SWARM_USER ? <T>You</T> : author}
            </SwarmMemberLink>
            {member && <AuthorModel member={member} peer={peer} />}
            {failure !== null ? (
              <span className="text-destructive-foreground">
                {gt({ context: "agent status" })`Failed`}
              </span>
            ) : recipients.length === 0 ? null : (
              <span className="min-w-0 text-secondary-label">
                {reachesEveryone(message, recipients, details.peers) ? (
                  gt`to everyone`
                ) : (
                  <T>
                    to <Var>{recipientLinks}</Var>
                  </T>
                )}
              </span>
            )}
          </div>
          <MessageTime createdAt={message.createdAt} />
        </div>
        {failure !== null && (preview === null || expanded) ? (
          <p className="mt-0.5 leading-relaxed whitespace-pre-line text-destructive-foreground wrap-anywhere select-text">
            <SwarmPlainText {...scope} text={text} />
          </p>
        ) : preview === null || expanded ? (
          <div className="mt-0.5 select-text">
            <SwarmMarkdown {...scope} text={text} author={peer} />
          </div>
        ) : (
          <p
            className={cn(
              "mt-0.5 line-clamp-4 leading-relaxed whitespace-pre-line wrap-anywhere select-text",
              failure !== null && "text-destructive-foreground",
            )}
          >
            <SwarmPlainText {...scope} text={preview} />
          </p>
        )}
        {preview === null ? null : (
          <InlineButton onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
            {expanded ? <T>Show less</T> : <T>Read all</T>}
          </InlineButton>
        )}
        <Attachments message={message} details={details} environmentId={threadRef.environmentId} />
      </div>
    </li>
  );
}

export function SwarmMessages({
  details,
  threadRef,
  history,
}: {
  details: SwarmDetails;
  threadRef: ScopedThreadRef;
  history: SwarmHistory;
}) {
  const gt = useGT();
  return (
    // Reversed, so it opens at the newest message and stays there as more arrive.
    <div className="flex min-h-0 flex-1 flex-col-reverse overflow-y-auto">
      <div className="mb-auto py-1">
        {history.earlier ? (
          <div className="flex justify-center py-2">
            <Button
              variant="ghost"
              size="xs"
              disabled={history.loadingEarlier}
              onClick={history.earlier}
            >
              <T>Load earlier messages</T>
            </Button>
          </div>
        ) : null}
        {details.latestSeq === 0 ? (
          <p className="px-3 py-3 text-sm text-secondary-label">
            <T>The agents write to each other here. Nothing yet.</T>
          </p>
        ) : null}
        <ol
          aria-label={gt`Messages`}
          aria-busy={history.loadingLater || history.loadingEarlier || undefined}
        >
          {history.messages.map((message) =>
            message.kind === "system" ? (
              <EventRow
                key={message.id}
                message={message}
                details={details}
                threadRef={threadRef}
              />
            ) : (
              <MessageRow
                key={message.id}
                message={message}
                details={details}
                threadRef={threadRef}
              />
            ),
          )}
        </ol>
        {history.later ? (
          <div className="flex justify-center py-2">
            <Button variant="ghost" size="xs" onClick={history.later}>
              <T>Load later messages</T>
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
