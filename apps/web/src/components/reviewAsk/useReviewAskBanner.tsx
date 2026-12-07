import { useAtom, useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentRpcFailure,
  EnvironmentRpcStreamValue,
  EnvironmentRpcSuccess,
} from "@t3tools/client-runtime/rpc";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import type { ScopedThreadRef, ThreadPullRequestLink, WS_METHODS } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, CircleCheckIcon, EyeIcon, MessageSquareIcon } from "lucide-react";

import { useEnvironmentSettings } from "~/hooks/useSettings";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useOpenPrLink } from "~/lib/openPullRequestLink";
import { reviewAskAtomFamily, reviewAskCommands, reviewAskQueries } from "~/rpc/reviewAsk";
import { useEnvironmentQuerySelector } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import type { ComposerBannerStackItem } from "../chat/ComposerBannerStack";
import { ComposerBanner } from "../chat/ComposerBanner";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { safeLinkUrl } from "../slack/slackMrkdwn";
import { Button } from "../ui/button";
import { askEntryAvailable, deriveReviewAskView, type ReviewAskView } from "./reviewAsk.logic";

export type ReviewAskRecord = EnvironmentRpcStreamValue<typeof WS_METHODS.reviewAskSubscribe>;
export type ReviewAskAsk = NonNullable<ReviewAskRecord["ask"]>;
export type ReviewAskPrefill = Pick<ReviewAskAsk, "reviewer" | "where">;
export type ReviewerSuggestions = EnvironmentRpcSuccess<typeof WS_METHODS.reviewAskSuggest>;

export type ReviewAskFailure = Extract<
  EnvironmentRpcFailure<typeof WS_METHODS.reviewAskSend>,
  { readonly _tag: "ReviewAskError" }
>;
type ReviewAskMode = "send" | "draft";
export type ReviewAskStatus =
  | { readonly kind: "idle" }
  | { readonly kind: "sending"; readonly mode: ReviewAskMode }
  | { readonly kind: "draft-exists" }
  | { readonly kind: "unknown"; readonly mode: ReviewAskMode }
  | {
      readonly kind: "error";
      readonly mode: ReviewAskMode;
      readonly reason: ReviewAskFailure["reason"] | "other";
      readonly detail: string;
    };

/** What the user has done in the editor; it outlives hiding the editor and switching threads. */
interface ReviewAskForm {
  readonly picked: ReviewAskAsk["reviewer"] | null;
  readonly where: ReviewAskAsk["where"] | null;
  /** The picked thread's Slack label, kept because its origin message can leave loaded history. */
  readonly whereLabel: string | null;
  readonly message: string | null;
  readonly markReady: boolean;
  readonly status: ReviewAskStatus;
}

const EMPTY_FORM: ReviewAskForm = {
  picked: null,
  where: null,
  whereLabel: null,
  message: null,
  markReady: true,
  status: { kind: "idle" },
};

interface ReviewAskUi {
  readonly editing: boolean;
  readonly form: ReviewAskForm;
  readonly prefill: ReviewAskPrefill | null;
  /** The record a send returned, shown only while the subscription still holds `replaces`. */
  readonly sent: {
    readonly record: ReviewAskRecord;
    readonly replaces: ReviewAskRecord | undefined;
  } | null;
}

const IDLE: ReviewAskUi = { editing: false, form: EMPTY_FORM, prefill: null, sent: null };

// Shared by the bar, the panel and both entry points, and kept across composer remounts.
const reviewAskUiAtom = Atom.family((_key: string) =>
  Atom.make<ReviewAskUi>(IDLE).pipe(Atom.keepAlive),
);

const NO_RECORDS = Atom.make(
  AsyncResult.initial<ReadonlyMap<string, ReviewAskRecord>, never>(false),
);

export function pullRequestRefLabel(link: Pick<ThreadPullRequestLink, "url" | "number">): string {
  return `${link.url.includes("/-/merge_requests/") ? "!" : "#"}${link.number}`;
}

export function slackOpenUrl(input: {
  permalink?: string | undefined;
  channelId: string;
}): string | null {
  const permalink = input.permalink === undefined ? null : safeLinkUrl(input.permalink);
  return (
    permalink ?? `https://slack.com/app_redirect?channel=${encodeURIComponent(input.channelId)}`
  );
}

export function suggestionsAtom(threadRef: ScopedThreadRef, link: ThreadPullRequestLink) {
  const authorUsername = link.snapshot?.author?.login;
  return reviewAskQueries.suggest({
    environmentId: threadRef.environmentId,
    input: {
      threadId: threadRef.threadId,
      prUrl: link.url,
      ...(authorUsername === undefined ? {} : { authorUsername }),
    },
  });
}

/** Everything about one thread's review ask that the bar, the panel and the entry points share. */
export function useReviewAsk(
  threadRef: ScopedThreadRef | null,
  links: ReadonlyArray<ThreadPullRequestLink> | undefined,
) {
  const enabled = useEnvironmentSettings(
    threadRef?.environmentId ?? ("" as ScopedThreadRef["environmentId"]),
    (settings) => settings.reviewAskEnabled,
  );
  const link = (links ? resolveThreadCurrentPullRequestLink(links) : null) ?? undefined;
  const live = threadRef !== null && askEntryAvailable({ enabled, link });
  const recordResult = useAtomValue(
    live
      ? reviewAskAtomFamily({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        })
      : NO_RECORDS,
  );
  const [ui, setUi] = useAtom(
    reviewAskUiAtom(JSON.stringify([threadRef?.environmentId, threadRef?.threadId, link?.url])),
  );
  const records = AsyncResult.getOrElse(recordResult, () => undefined);
  const subscribed = link === undefined ? undefined : records?.get(link.url);
  const record = ui.sent !== null && ui.sent.replaces === subscribed ? ui.sent.record : subscribed;
  const view: ReviewAskView = deriveReviewAskView({
    enabled: live,
    link,
    record,
    editing: ui.editing,
  });
  const undismiss = useAtomCommand(reviewAskCommands.undismiss);

  const openEditor = () => {
    if (threadRef === null || link === undefined) return;
    const prefill =
      view.kind === "offered" && view.prefill !== null
        ? view.prefill
        : record?.ask
          ? { reviewer: record.ask.reviewer, where: record.ask.where }
          : ui.prefill;
    if (record?.dismissed) {
      void undismiss({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, prUrl: link.url },
      });
    }
    setUi((current) => ({ ...current, editing: true, prefill }));
  };

  return {
    threadRef,
    link,
    record,
    view,
    prefill: ui.prefill,
    /** The entry points offer Ask for review whenever the bar is not already editing. */
    entryAvailable: live && view.kind !== "editing",
    openEditor,
    form: ui.form,
    updateForm: (patch: Partial<ReviewAskForm>) =>
      setUi((current) => ({ ...current, form: { ...current.form, ...patch } })),
    hideEditor: () => setUi((current) => ({ ...current, editing: false })),
    discardEditor: () => setUi((current) => ({ ...current, editing: false, form: EMPTY_FORM })),
    settle: (sent: ReviewAskRecord) =>
      setUi((current) => ({
        ...current,
        editing: false,
        form: EMPTY_FORM,
        sent: { record: sent, replaces: subscribed },
      })),
    forget: (prefill: ReviewAskPrefill | null) =>
      setUi((current) => ({ ...current, editing: false, prefill, sent: null })),
  };
}

export type ReviewAskState = ReturnType<typeof useReviewAsk>;

function selectFirstSuggestedName(
  result: AsyncResult.AsyncResult<ReviewerSuggestions, unknown>,
): string | null {
  return AsyncResult.isSuccess(result) ? (result.value.people[0]?.name ?? null) : null;
}

export function useReviewAskBanner(
  threadRef: ScopedThreadRef,
  links: ReadonlyArray<ThreadPullRequestLink> | undefined,
): ComposerBannerStackItem | null {
  const gt = useGT();
  const state = useReviewAsk(threadRef, links);
  const { link, view } = state;
  const offeredWithoutPrefill = view.kind === "offered" && view.prefill === null;
  const suggestedName = useEnvironmentQuerySelector(
    offeredWithoutPrefill && link !== undefined ? suggestionsAtom(threadRef, link) : null,
    selectFirstSuggestedName,
  );
  const dismiss = useAtomCommand(reviewAskCommands.dismiss);
  const stop = useAtomCommand(reviewAskCommands.stop);
  const openPrLink = useOpenPrLink(threadRef);
  if (link === undefined || link.snapshot === null) return null;
  const input = { threadId: threadRef.threadId, prUrl: link.url };
  const target = { environmentId: threadRef.environmentId, input };
  const ref = pullRequestRefLabel(link);

  const stopWatching = (ask: ReviewAskAsk) => {
    state.forget({ reviewer: ask.reviewer, where: ask.where });
    void stop(target);
  };
  const openInSlack = (ask: ReviewAskAsk) => {
    const href = slackOpenUrl({
      permalink: ask.permalink ?? (ask.where.kind === "thread" ? ask.where.permalink : undefined),
      channelId: ask.channelId,
    });
    return href === null ? null : (
      <Button
        variant="ghost"
        size="xs"
        render={<a href={href} target="_blank" rel="noopener noreferrer" />}
      >
        {gt("Open in Slack")}
        <ArrowUpRightIcon aria-hidden className="size-3.5" />
      </Button>
    );
  };
  const watchingActions = (ask: ReviewAskAsk) => (
    <>
      {openInSlack(ask)}
      <Button variant="ghost" size="xs" onClick={() => stopWatching(ask)}>
        {gt("Stop watching")}
      </Button>
    </>
  );

  switch (view.kind) {
    case "offered": {
      const reviewerName = view.prefill?.reviewer.name ?? suggestedName;
      const dismissLabel = gt("Not now. Ask for review stays on the MR chip.");
      return {
        id: "review-ask",
        variant: "default",
        group: "attention",
        icon: link.snapshot.isDraft ? <PullRequestGlyph.draft /> : <PullRequestGlyph.pullRequest />,
        title: gt("{ref} passed its pipeline", { ref }),
        ...(reviewerName === null
          ? {}
          : { description: gt("Suggested reviewer: {name}", { name: reviewerName }) }),
        actions: (
          <>
            <Button size="xs" data-review-ask-open="" onClick={state.openEditor}>
              {gt("Ask for review…")}
            </Button>
            <ComposerBanner.Dismiss
              aria-label={dismissLabel}
              title={dismissLabel}
              onClick={() => void dismiss(target)}
            />
          </>
        ),
      };
    }
    case "waiting":
      return {
        id: "review-ask",
        variant: "default",
        group: "attention",
        icon: <EyeIcon />,
        title: <WaitingTitle ask={view.ask} />,
        description: gt("Watching {ref} for approval", { ref }),
        actions: watchingActions(view.ask),
      };
    case "draft-saved":
      return {
        id: "review-ask",
        variant: "default",
        group: "attention",
        icon: <MessageSquareIcon />,
        title:
          view.ask.where.kind === "dm"
            ? gt("Draft saved in Slack for {name}, not sent yet", {
                name: firstName(view.ask.reviewer.name),
              })
            : gt("Draft saved in the Slack thread, not sent yet"),
        description: gt("Watching {ref} for approval", { ref }),
        actions: watchingActions(view.ask),
      };
    case "approved": {
      const dismissLabel = gt("Dismiss", { $context: "hides the approved review ask" });
      return {
        id: "review-ask",
        variant: "default",
        group: "attention",
        icon: <CircleCheckIcon className="text-success" />,
        title: gt("{ref} approved", { ref }),
        actions: (
          <>
            <Button variant="ghost" size="xs" onClick={(event) => openPrLink(event, link.url)}>
              {gt("Open MR", { $context: "opens the merge request" })}
              <ArrowUpRightIcon aria-hidden className="size-3.5" />
            </Button>
            <ComposerBanner.Dismiss
              aria-label={dismissLabel}
              title={dismissLabel}
              onClick={() => {
                state.forget(null);
                // Dismissing first keeps the cleared ask from offering the bar again.
                void dismiss(target).then(() => stop(target));
              }}
            />
          </>
        ),
      };
    }
    case "hidden":
    case "editing":
    case "dismissed":
      return null;
  }
}

// Its own component so the minute tick re-renders this title, not the whole composer.
function WaitingTitle({ ask }: { ask: ReviewAskAsk }) {
  const gt = useGT();
  const messages = useMessages();
  // The minute tick is UTC without a zone suffix, which Date.parse would read as local time.
  const nowMs = Date.parse(`${useNowMinute()}Z`);
  return gt("Waiting on {name}, asked {time}", {
    name: ask.reviewer.name,
    time: formatRelativeTimeLabel(ask.sentAt ?? ask.askedAt, nowMs, messages),
  });
}

export function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? name;
}
