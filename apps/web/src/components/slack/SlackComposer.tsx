import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  SlackConversationRef,
  SlackMessage,
  SlackUserId,
} from "@t3tools/contracts";
import { useGT, part, plural } from "gt-react";
import { ArrowUpIcon, CircleAlertIcon } from "lucide-react";
import { useContext, useEffect, useState } from "react";

import { cn } from "~/lib/utils";
import { useAtomCommand } from "~/state/use-atom-command";

import { ComposerBanner } from "../chat/ComposerBanner";
import { ComposerBannerStack, type ComposerBannerStackItem } from "../chat/ComposerBannerStack";
import { ComposerSurface, composerMainSurfaceClassName } from "../chat/ComposerSurface";
import { Button } from "../ui/button";
import {
  reconcileSlackOutbox,
  slackOutbox,
  slackOutboxDiscard,
  slackOutboxFail,
  slackOutboxNextExpiry,
  slackOutboxRetry,
  slackOutboxSend,
  slackOutboxSucceed,
  slackOutboxUnconfirmed,
  slackSendOutcome,
  type SlackOutboxItem,
  type SlackSendFailure,
} from "./slackOutbox.logic";
import { newestSlackTs } from "./slackPresentation.logic";
import { sendSlackMessage } from "./slackSend";

let outboxIds = 0;
const nextOutboxId = () => `slack-outbox-${outboxIds++}`;

/** Sends from the open conversation and tracks each message until Slack has it. */
export function useSlackOutbox({
  environmentId,
  conversation,
  messages,
  viewerId,
}: {
  readonly environmentId: EnvironmentId;
  readonly conversation: SlackConversationRef;
  readonly messages: ReadonlyArray<SlackMessage>;
  readonly viewerId: SlackUserId | undefined;
}) {
  const registry = useContext(RegistryContext);
  const atom = slackOutbox(environmentId, conversation);
  const stored = useAtomValue(atom);
  const canSend = useAtomValue(sendSlackMessage.permissionAtom(environmentId));
  const post = useAtomCommand(sendSlackMessage, { reportFailure: false });
  const [now, setNow] = useState(Date.now);
  const items = reconcileSlackOutbox(stored, messages, viewerId, now);
  const reconciled = items !== stored;
  const nextExpiry = slackOutboxNextExpiry(items);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops delivered messages from the shared outbox so they cannot come back once the conversation pages them out
  useEffect(() => {
    if (!reconciled) return;
    registry.update(atom, (current) => reconcileSlackOutbox(current, messages, viewerId, now));
  }, [reconciled, registry, atom, messages, viewerId, now]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a clock: Sent stays on screen for a moment after the server answers
  useEffect(() => {
    if (nextExpiry === undefined) return;
    // A timer that fires early must still pass the expiry, or nothing would arm the next one.
    const timeout = setTimeout(
      () => setNow(Math.max(Date.now(), nextExpiry)),
      Math.max(0, nextExpiry - Date.now()),
    );
    return () => clearTimeout(timeout);
  }, [nextExpiry]);

  const deliver = async (id: string, text: string) => {
    const result = await post({
      environmentId,
      input: {
        channelId: conversation.channelId,
        ...(conversation.threadTs === undefined ? {} : { threadTs: conversation.threadTs }),
        text,
      },
    });
    if (result._tag === "Success") {
      const message = result.value.message;
      registry.update(atom, (current) => slackOutboxSucceed(current, id, message, Date.now()));
      return;
    }
    const outcome = slackSendOutcome(squashAtomCommandFailure(result));
    registry.update(atom, (current) =>
      outcome.state === "failed"
        ? slackOutboxFail(current, id, outcome.reason)
        : slackOutboxUnconfirmed(current, id),
    );
  };

  return {
    canSend,
    items,
    send: (text: string) => {
      const id = nextOutboxId();
      const before = registry.get(atom);
      const after = slackOutboxSend(before, {
        id,
        text,
        now: Date.now(),
        newestTs: newestSlackTs(messages),
      });
      if (after === before) return;
      registry.set(atom, after);
      void deliver(id, after.at(-1)!.text);
    },
    retry: (id: string) => {
      const before = registry.get(atom);
      const after = slackOutboxRetry(before, id);
      if (after === before) return;
      registry.set(atom, after);
      const item = after.find((entry) => entry.id === id);
      if (item !== undefined) void deliver(id, item.text);
    },
    discard: (id: string) => registry.update(atom, (current) => slackOutboxDiscard(current, id)),
  };
}

type Gt = ReturnType<typeof useGT>;

function failureText(gt: Gt, failure: SlackSendFailure | null): string {
  switch (failure?.reason) {
    case "rate-limited":
      return failure.retryAfterSeconds === undefined
        ? gt`Slack is busy. Try again in a moment.`
        : gt`Slack is busy. Try again in ${plural({ count: failure.retryAfterSeconds }, { one: part`${{ count: failure.retryAfterSeconds }} second`, other: part`${{ count: failure.retryAfterSeconds }} seconds` })}.`;
    case "unauthenticated":
      return gt`RuCode is signed out of Slack.`;
    case "missing-tool":
      return gt`RuCode can't find the Slack command on this machine.`;
    case "missing-scope":
      return gt`Slack hasn't given RuCode access to post here.`;
    case "not-found":
      return gt`Slack couldn't find this conversation.`;
    case "unavailable":
      return gt`Slack can't be reached right now.`;
    case "forbidden":
      return gt`This connection can only read Slack.`;
    case "failed":
    case undefined:
      return gt`Slack refused the message.`;
  }
}

const SEND_BUTTON_CLASS =
  "flex size-8 items-center justify-center rounded-full bg-message-action text-message-action-foreground shadow-xs transition-all duration-150 enabled:cursor-pointer enabled:shadow-message-action/24 enabled:inset-shadow-control-highlight hover:scale-105 hover:bg-message-action-hover active:shadow-none active:inset-shadow-control-pressed disabled:pointer-events-none disabled:bg-foreground/12 disabled:text-muted-foreground disabled:shadow-none";

export function SlackComposer({
  placement,
  isThread,
  recipient,
  items,
  onSend,
  onRetry,
  onDiscard,
}: {
  readonly placement: "page" | "panel";
  readonly isThread: boolean;
  /** The conversation's title; empty while it is unknown. */
  readonly recipient: string;
  readonly items: ReadonlyArray<SlackOutboxItem>;
  readonly onSend: (text: string) => void;
  readonly onRetry: (id: string) => void;
  readonly onDiscard: (id: string) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState("");
  const placeholder = isThread
    ? gt`Reply in thread`
    : recipient === ""
      ? gt`Write a message`
      : gt`Message ${{ recipient }}`;
  const blank = draft.trim().length === 0;

  const submit = () => {
    if (blank) return;
    onSend(draft);
    setDraft("");
  };

  const banners: ReadonlyArray<ComposerBannerStackItem> = items.flatMap(
    (item): ReadonlyArray<ComposerBannerStackItem> => {
      if (item.state !== "failed" && item.state !== "unconfirmed") return [];
      const unconfirmed = item.state === "unconfirmed";
      return [
        {
          id: item.id,
          variant: unconfirmed ? "warning" : "error",
          icon: <CircleAlertIcon />,
          title: unconfirmed
            ? gt`Slack didn't confirm this message`
            : recipient === ""
              ? gt`Your message wasn't sent`
              : gt`Your reply to ${{ recipient }} wasn't sent`,
          description: unconfirmed
            ? gt`Check the conversation before you retry.`
            : failureText(gt, item.reason),
          actions: (
            <>
              <Button size="xs" variant="outline" onClick={() => onRetry(item.id)}>
                {gt`Retry`}
              </Button>
              <Button size="xs" variant="ghost" onClick={() => onDiscard(item.id)}>
                {gt`Discard`}
              </Button>
            </>
          ),
        },
      ];
    },
  );

  return (
    <div
      className={cn("shrink-0", placement === "page" ? "px-3 pb-4 sm:px-12 sm:pb-5" : "px-3 pb-3")}
    >
      <ComposerSurface.Shell>
        <ComposerSurface.Host>
          <form
            className="relative z-10 flex flex-col"
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            <ComposerBanner.Dock>
              <ComposerBanner.Column>
                <ComposerBannerStack items={banners} />
              </ComposerBanner.Column>
            </ComposerBanner.Dock>
            <div data-chat-composer-main-surface="true" className={composerMainSurfaceClassName()}>
              <textarea
                rows={2}
                className="field-sizing-content max-h-64 min-h-[2lh] w-full resize-none bg-transparent px-3.5 pt-3 pb-1 text-base text-foreground outline-none wrap-anywhere placeholder:text-muted-foreground/70 sm:text-sm"
                aria-label={placeholder}
                placeholder={placeholder}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key !== "Enter" || event.shiftKey) return;
                  event.preventDefault();
                  if (!event.repeat) submit();
                }}
              />
              <div className="flex items-center justify-end gap-2 px-2.5 pb-2.5">
                <button
                  type="submit"
                  className={SEND_BUTTON_CLASS}
                  disabled={blank}
                  aria-label={isThread ? gt`Reply` : gt`Send`}
                >
                  <ArrowUpIcon aria-hidden className="size-4" />
                </button>
              </div>
            </div>
          </form>
        </ComposerSurface.Host>
      </ComposerSurface.Shell>
    </div>
  );
}
