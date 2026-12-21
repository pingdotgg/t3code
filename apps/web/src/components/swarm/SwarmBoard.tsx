import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ScopedThreadRef,
  SwarmDetails,
  SwarmMessage,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  AtSignIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  GitCommitHorizontalIcon,
  InfoIcon,
  SendIcon,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { formatEnvironmentQueryError } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatFullTimestamp, formatShortTimestamp } from "~/timestampFormat";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Button } from "../ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Textarea } from "../ui/textarea";
import { SwarmImage } from "./SwarmImage";
import type { SwarmHistory } from "./useSwarmMessages";

interface BoardProps {
  environmentId: EnvironmentId;
  details: SwarmDetails;
  history: SwarmHistory;
  refresh: () => void;
}

function Message({
  message,
  details,
  environmentId,
  threads,
}: Pick<BoardProps, "details" | "environmentId"> & {
  message: SwarmMessage;
  threads: ReadonlyMap<string, ScopedThreadRef>;
}) {
  const gt = useGT();
  const timestamp = useClientSettings((s) => s.timestampFormat);
  const { seq, author, createdAt, kind, text } = message;
  const parts = text.split(/(?<![a-z0-9_@-])(@[a-z0-9_-]{1,24})(?![a-z0-9_-])/gi);
  return (
    <li
      className={cn(
        "grid grid-cols-[3.5rem_minmax(0,1fr)] gap-x-3 py-3 pe-5 ps-2",
        kind === "error" && "bg-destructive/6",
        kind === "system" && "bg-muted/55",
      )}
    >
      <span className="text-end text-secondary-label tabular-nums">#{seq}</span>
      <div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 wrap-anywhere">
          <strong className="font-medium">{author}</strong>
          {kind === "error" && (
            <span className="flex items-center gap-1 text-destructive-foreground">
              <CircleAlertIcon aria-hidden className="size-3.5" />
              <T>Error</T>
            </span>
          )}
          {kind === "system" && (
            <span className="flex items-center gap-1 text-info-foreground">
              <InfoIcon aria-hidden className="size-3.5" />
              <T>System</T>
            </span>
          )}
          {message.wake?.length ? (
            <span>{gt`Wake ${{ names: message.wake.join(", ") }}`}</span>
          ) : null}
          {message.steer?.length ? (
            <span>{gt`Steer ${{ names: message.steer.join(", ") }}`}</span>
          ) : null}
          <SharedTooltipTrigger
            label={formatFullTimestamp(createdAt, timestamp)}
            render={
              <time
                dateTime={createdAt}
                className="ms-auto text-xs text-secondary-label tabular-nums"
              />
            }
          >
            {formatShortTimestamp(createdAt, timestamp)}
          </SharedTooltipTrigger>
        </div>
        <p className="mt-1 whitespace-pre-wrap wrap-anywhere select-text">
          {Array.from(parts.entries(), ([index, part]) => {
            if (index % 2 === 0) return part;
            const thread = threads.get(part.slice(1).toLowerCase());
            return thread ? (
              <Link
                key={index}
                to="/$environmentId/$threadId"
                params={buildThreadRouteParams(thread)}
                className="font-medium text-info-foreground underline-offset-2 hover:underline"
              >
                {part}
              </Link>
            ) : (
              <span key={index} className="font-medium text-info-foreground">
                {part}
              </span>
            );
          })}
        </p>
        {message.attachments?.length ? (
          <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-2">
            {Array.from(message.attachments.entries(), ([index, file]) =>
              "commit" in file ? (
                <span
                  key={index}
                  aria-label={gt`Commit`}
                  className="inline-flex min-w-0 items-center gap-1.5"
                >
                  <GitCommitHorizontalIcon aria-hidden className="size-4 shrink-0" />
                  <code className="font-mono text-sm wrap-anywhere select-text">{file.commit}</code>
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
                  <span className="wrap-anywhere">{file.pr}</span>
                </a>
              ) : (
                <SwarmImage
                  key={index}
                  details={details}
                  environmentId={environmentId}
                  author={author}
                  image={file.image}
                />
              ),
            )}
          </div>
        ) : null}
      </div>
    </li>
  );
}

type Delivery = "wake" | "steer";

function Composer({ details, environmentId, refresh }: Omit<BoardProps, "history">) {
  const gt = useGT();
  const m = useMessages();
  const post = useAtomCommand(serverEnvironment.swarmPost, { reportFailure: false });
  const permitted = useAtomValue(serverEnvironment.swarmPost.permissionAtom(environmentId));
  const canPost = permitted && details.swarm.status === "active";
  const [draft, setDraft] = useState("");
  const [delivery, setDelivery] = useState<ReadonlyMap<string, Delivery>>(() => new Map());
  const [posting, setPosting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const recipients = [
    "coordinator",
    ...details.peers.filter((p) => p.state !== "killed").map((p) => p.name),
  ];
  const everyone = delivery.get("everyone");
  const selected = everyone ? ["everyone"] : recipients;
  const targets = {
    wake: selected.filter((name) => delivery.get(name) === "wake"),
    steer: selected.filter((name) => delivery.get(name) === "steer"),
  };
  const toggle = (mode: Delivery, name: string, checked: boolean) => {
    if (name === "everyone") {
      setDelivery(checked ? new Map([["everyone", mode]]) : new Map());
      return;
    }
    // Keep a broadcast until an individual exception needs an explicit roster.
    const next = everyone
      ? new Map(recipients.map((recipient) => [recipient, everyone] as const))
      : new Map(delivery);
    if (checked) next.set(name, mode);
    else next.delete(name);
    setDelivery(next);
  };
  const insert = (name: string) => {
    const input = field.current;
    if (!input) return;
    const left = draft.slice(0, input.selectionStart);
    const prefix = left + (left && !/\s$/.test(left) ? " " : "") + "@" + name + " ";
    setDraft(prefix + draft.slice(input.selectionEnd));
    queueMicrotask(() => {
      input.focus();
      input.setSelectionRange(prefix.length, prefix.length);
    });
  };
  const send = async () => {
    const text = draft.trim();
    if (!canPost || !text || posting) return;
    setPosting(true);
    setError(null);
    const result = await post({
      environmentId,
      input: { swarmId: details.swarm.swarmId, text, ...targets },
    });
    setPosting(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    setDraft("");
    setDelivery(new Map());
    refresh();
    field.current?.focus();
  };
  if (!canPost && !draft) return null;
  return (
    <div className="shrink-0 border-t bg-muted/35 px-4 py-2.5">
      {error && (
        <div role="alert" className="pb-2 text-destructive-foreground">
          {error}
        </div>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex min-w-0 grow basis-72 items-end gap-2">
          <Menu>
            <MenuTrigger
              disabled={posting || !canPost}
              render={<Button size="icon" variant="ghost" aria-label={gt`Mention`} />}
            >
              <AtSignIcon aria-hidden />
            </MenuTrigger>
            <MenuPopup align="start" side="top" finalFocus={field}>
              <p className="px-2 py-1 text-sm">
                <T>Mentions don’t wake peers.</T>
              </p>
              <MenuSeparator />
              {["everyone", "coordinator", ...details.peers.map((p) => p.name)].map((name) => (
                <MenuItem key={name} onClick={() => insert(name)}>
                  @{name}
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
          <div className="min-w-0 flex-1">
            <Textarea
              ref={field}
              rows={1}
              placeholder={gt`Message the swarm`}
              aria-label={gt`Message the swarm`}
              readOnly={posting || !canPost}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
          </div>
        </div>
        <div className="ms-auto flex flex-wrap items-center justify-end gap-1">
          {(["wake", "steer"] as const).map((mode) => (
            <Menu key={mode}>
              <MenuTrigger disabled={posting || !canPost} render={<Button variant="ghost" />}>
                {mode === "wake" ? gt`Wake` : gt`Steer`}
                {targets[mode].length > 0 && (
                  <span className="max-w-32 truncate text-info-foreground">
                    {targets[mode].join(", ")}
                  </span>
                )}
                <ChevronDownIcon aria-hidden />
              </MenuTrigger>
              <MenuPopup side="top" align="end" finalFocus={field}>
                <p className="max-w-64 px-2 py-1 text-sm">
                  {mode === "wake"
                    ? gt`Idle recipients start now. Busy recipients get the message after their turn.`
                    : gt`Idle recipients start now. Busy recipients get the message between tool calls.`}
                </p>
                <MenuSeparator />
                {["everyone", ...recipients].map((name) => (
                  <MenuCheckboxItem
                    key={name}
                    checked={(everyone ?? delivery.get(name)) === mode}
                    closeOnClick={false}
                    onCheckedChange={(checked) => toggle(mode, name, checked)}
                  >
                    {name}
                  </MenuCheckboxItem>
                ))}
              </MenuPopup>
            </Menu>
          ))}
          <Button
            variant="outline"
            disabled={!canPost || !draft.trim() || posting}
            onClick={() => void send()}
          >
            <SendIcon aria-hidden />
            <T>Send</T>
          </Button>
        </div>
      </div>
    </div>
  );
}

export function SwarmBoard({ environmentId, details, history, refresh }: BoardProps) {
  const gt = useGT();
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const last = history.messages.at(-1)?.seq;
  const threads = new Map<string, ScopedThreadRef>(details.peers.map((peer) => [peer.name, peer]));
  threads.set("coordinator", { environmentId, threadId: details.swarm.coordinatorThreadId });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follow appended messages only while the reader is at the bottom
  useLayoutEffect(() => {
    const pane = scroll.current;
    if (last !== undefined && pane && follow.current) pane.scrollTop = pane.scrollHeight;
  }, [last]);
  return (
    <>
      <div
        ref={scroll}
        className="min-h-0 flex-1 overflow-y-auto"
        onScroll={(event) => {
          const pane = event.currentTarget;
          follow.current = pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 2;
        }}
      >
        {history.earlier && (
          <div className="flex justify-center py-2">
            <Button
              variant="ghost"
              size="sm"
              disabled={history.loadingEarlier}
              onClick={history.earlier}
            >
              <T>Load earlier messages</T>
            </Button>
          </div>
        )}
        {details.latestSeq === 0 && (
          <p className="p-5">
            <T>No messages yet</T>
          </p>
        )}
        <ol
          aria-label={gt`Messages`}
          aria-busy={history.loadingLater || history.loadingEarlier}
          className="divide-y divide-border/60"
        >
          {history.messages.map((message) => (
            <Message
              key={message.id}
              message={message}
              threads={threads}
              environmentId={environmentId}
              details={details}
            />
          ))}
        </ol>
        {history.later && (
          <div className="flex justify-center py-2">
            <Button variant="ghost" size="sm" onClick={history.later}>
              <T>Load later messages</T>
            </Button>
          </div>
        )}
      </div>
      <Composer details={details} environmentId={environmentId} refresh={refresh} />
    </>
  );
}
