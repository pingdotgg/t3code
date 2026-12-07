import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentRpcSuccess } from "@t3tools/client-runtime/rpc";
import type { ScopedThreadRef, ThreadPullRequestLink, WS_METHODS } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { memo, useId, useRef, useState, type KeyboardEvent } from "react";
import { flushSync } from "react-dom";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { reviewAskCommands, reviewAskQueries } from "~/rpc/reviewAsk";
import { useQuietThreadProjection } from "~/state/entities";
import { useDebouncedValue } from "~/state/queries";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { ComposerBanner } from "../chat/ComposerBanner";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { SlackNotConnectedSentence } from "../slack/SlackNotConnectedSentence";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Combobox,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import {
  Select,
  SelectButton,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Textarea } from "../ui/textarea";
import { currentHeadOf, defaultReviewAskMessage, slackOriginOf } from "./reviewAsk.logic";
import {
  firstName,
  pullRequestRefLabel,
  slackOpenUrl,
  suggestionsAtom,
  useReviewAsk,
  type ReviewAskAsk,
  type ReviewAskFailure,
  type ReviewAskState,
  type ReviewAskStatus,
} from "./useReviewAskBanner";

type Reviewer = ReviewAskAsk["reviewer"];
type Where = ReviewAskAsk["where"];
type SendResult = AtomCommandResult<
  EnvironmentRpcSuccess<typeof WS_METHODS.reviewAskSend>,
  unknown
>;

interface ToOption {
  readonly key: string;
  readonly name: string;
  readonly detail: string;
  readonly slackUserId: Reviewer["slackUserId"] | null;
  readonly gitlabUsername?: string;
}

const MESSAGE_MAX_LENGTH = 4_000;
const SLACK_SEARCH_MAX_LENGTH = 80;
const SLACK_SEARCH_DEBOUNCE_MS = 250;
const GROUP_LABEL_CLASS = "px-2 py-1.5 text-xs font-medium text-muted-foreground";
const MENU_NOTE_CLASS = "px-2 py-1.5 text-xs text-muted-foreground";

function isReviewAskFailure(error: unknown): error is ReviewAskFailure {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "ReviewAskError"
  );
}

function failureStatus(result: SendResult, mode: "send" | "draft"): ReviewAskStatus {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
    return { kind: "unknown", mode };
  }
  const error = squashAtomCommandFailure(result);
  if (!isReviewAskFailure(error)) {
    // Only an authorization refusal proves nothing went out; a dropped connection proves nothing.
    return typeof error === "object" &&
      error !== null &&
      "_tag" in error &&
      error._tag === "EnvironmentAuthorizationError"
      ? { kind: "error", mode, reason: "other", detail: "" }
      : { kind: "unknown", mode };
  }
  if (error.reason === "draft-exists") return { kind: "draft-exists" };
  if (error.reason === "slack" && error.slackError?.reason === "unavailable") {
    return { kind: "unknown", mode };
  }
  return { kind: "error", mode, reason: error.reason, detail: error.message };
}

function isInsidePopup(target: EventTarget): boolean {
  return (
    target instanceof Element &&
    target.closest("[data-slot=combobox-popup], [data-slot=select-popup]") !== null
  );
}

function whereKey(where: Where): string {
  return where.kind === "dm" ? "dm" : `thread:${where.channelId}:${where.threadTs}`;
}

export const ReviewAskPanel = memo(function ReviewAskPanel({
  threadRef,
  threadPullRequests,
}: {
  threadRef: ScopedThreadRef;
  threadPullRequests: ReadonlyArray<ThreadPullRequestLink> | undefined;
}) {
  const state = useReviewAsk(threadRef, threadPullRequests);
  const { link } = state;
  if (state.view.kind !== "editing" || link?.snapshot == null) return null;
  return <ReviewAskEditor key={link.url} state={state} threadRef={threadRef} link={link} />;
});

function ReviewAskEditor({
  state,
  threadRef,
  link,
}: {
  state: ReviewAskState;
  threadRef: ScopedThreadRef;
  link: ThreadPullRequestLink;
}) {
  const gt = useGT();
  const ids = useId();
  const snapshot = link.snapshot!;
  const ref = pullRequestRefLabel(link);
  const suggestions = useEnvironmentQuery(suggestionsAtom(threadRef, link));
  const slackCommand = useEnvironmentSettings(
    threadRef.environmentId,
    (settings) => settings.slack.command,
  );
  const messages = useQuietThreadProjection(threadRef)?.projection.messages ?? [];
  const origin = slackOriginOf(
    messages.map((message) => ({ role: message.role, contextRecords: message.context?.records })),
  );
  const send = useAtomCommand(reviewAskCommands.send, { reportFailure: false });
  const { copyToClipboard, isCopied } = useCopyToClipboard();

  const { form, updateForm } = state;
  const { picked, where: pickedWhere, whereLabel, message: edited, markReady, status } = form;
  const [pendingGitlabUsername, setPendingGitlabUsername] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [menuOpen, setMenuOpen] = useState<boolean | null>(null);
  const [slackSignInNeeded, setSlackSignInNeeded] = useState(false);
  const sendingRef = useRef(false);

  const searchQuery = useDebouncedValue(
    query.trim().slice(0, SLACK_SEARCH_MAX_LENGTH),
    SLACK_SEARCH_DEBOUNCE_MS,
  );
  const search = useEnvironmentQuery(
    searchQuery.length > 0
      ? reviewAskQueries.searchPeople({
          environmentId: threadRef.environmentId,
          input: { query: searchQuery },
        })
      : null,
  );
  const searchFailure = search.failure;
  const searchUnauthenticated =
    isReviewAskFailure(searchFailure) && searchFailure.slackError?.reason === "unauthenticated";
  // A closed menu clears the query before the debounced search lets go of its old failure.
  if (searchUnauthenticated && query.trim().length > 0 && !slackSignInNeeded) {
    setSlackSignInNeeded(true);
  }
  if (search.isSuccess && slackSignInNeeded) setSlackSignInNeeded(false);

  const people = suggestions.data?.people ?? [];
  const suggestionsLoading = suggestions.data === null && suggestions.error === null;
  const suggestionsFailed = suggestions.data === null && suggestions.error !== null;
  const noSuggestions =
    suggestions.data !== null && (suggestions.data.source === "none" || people.length === 0);
  const firstSuggested = people[0];
  const reviewer: Reviewer | null =
    picked ??
    state.prefill?.reviewer ??
    (firstSuggested?.slackUserId
      ? {
          slackUserId: firstSuggested.slackUserId,
          name: firstSuggested.name,
          gitlabUsername: firstSuggested.gitlabUsername,
        }
      : null);
  const reviewerReason =
    reviewer === null
      ? null
      : (people.find((person) => person.slackUserId === reviewer.slackUserId)?.reasons[0] ?? null);
  const isMenuOpen = menuOpen ?? (noSuggestions && reviewer === null);

  const originWhere: Where | null =
    origin?.threadTs === undefined
      ? null
      : {
          kind: "thread",
          channelId: origin.channelId,
          threadTs: origin.threadTs,
          ...(origin.permalink === undefined ? {} : { permalink: origin.permalink }),
        };
  const prefillThread = state.prefill?.where.kind === "thread" ? state.prefill.where : null;
  const originThread = (threadWhere: Where, label: string) => ({
    where: threadWhere,
    label,
    name: gt("{label} thread", { label }),
    detail: gt("where this work started"),
  });
  const lastAskedThread = (threadWhere: Where) => ({
    where: threadWhere,
    label: null,
    name: gt("Slack thread"),
    detail: gt("where you asked last time"),
  });
  const knownOptions: ReadonlyArray<{
    where: Where;
    label: string | null;
    name: string;
    detail: string;
  }> = [
    {
      where: { kind: "dm" },
      label: null,
      name: gt("Direct message"),
      detail: reviewer === null ? "" : gt("with {name}", { name: firstName(reviewer.name) }),
    },
    ...(originWhere === null ? [] : [originThread(originWhere, origin!.label)]),
    ...(prefillThread === null ||
    (originWhere !== null && whereKey(originWhere) === whereKey(prefillThread))
      ? []
      : [lastAskedThread(prefillThread)]),
  ];
  const where = pickedWhere ?? state.prefill?.where ?? { kind: "dm" as const };
  const knownWhere = knownOptions.find((option) => whereKey(option.where) === whereKey(where));
  // A picked thread can drop out of the known options; the field must still show what Send submits.
  const selectedWhere =
    knownWhere ?? (whereLabel === null ? lastAskedThread(where) : originThread(where, whereLabel));
  const whereOptions = knownWhere === undefined ? [...knownOptions, selectedWhere] : knownOptions;

  const defaultMessage =
    reviewer === null
      ? ""
      : defaultReviewAskMessage({
          prRef: ref,
          title: snapshot.title,
          prUrl: link.url,
          reviewerSlackId: reviewer.slackUserId,
        });
  const message = edited ?? defaultMessage;
  const mention = reviewer === null ? null : `<@${reviewer.slackUserId}>`;
  const shownMention = reviewer === null ? null : `@${reviewer.name}`;
  const shownMessage =
    mention === null ? message : message.replaceAll(mention, () => shownMention!);

  const busy = status.kind === "sending";
  // The limit is on what Slack gets, where each mention is its id.
  const tooLong = message.length > MESSAGE_MAX_LENGTH;
  const canSubmit =
    !busy &&
    !suggestionsLoading &&
    !slackSignInNeeded &&
    reviewer !== null &&
    message.trim().length > 0 &&
    !tooLong;

  const matchesQuery = (name: string) =>
    query.trim().length === 0 || name.toLowerCase().includes(query.trim().toLowerCase());
  const suggestedOptions: ToOption[] = people
    .filter((person) => matchesQuery(person.name))
    .map((person) => ({
      key: `gitlab:${person.gitlabUsername}`,
      name: person.name,
      detail: person.reasons[0] ?? "",
      slackUserId: person.slackUserId,
      gitlabUsername: person.gitlabUsername,
    }));
  const suggestedSlackIds = new Set(suggestedOptions.map((option) => option.slackUserId));
  const slackOptions: ToOption[] = (searchQuery.length > 0 ? (search.data ?? []) : [])
    .filter((person) => !suggestedSlackIds.has(person.slackUserId))
    .map((person) => ({
      key: `slack:${person.slackUserId}`,
      name: person.name,
      detail: person.title ?? "",
      slackUserId: person.slackUserId,
    }));
  const options = [...suggestedOptions, ...slackOptions];

  const resetStatus = (): { status?: ReviewAskStatus } =>
    status.kind === "sending" ? {} : { status: { kind: "idle" } };
  const chooseReviewer = (next: Reviewer) => {
    updateForm({
      picked: next,
      message:
        edited === null || edited === defaultMessage
          ? null
          : mention === null
            ? edited
            : edited.replaceAll(mention, `<@${next.slackUserId}>`),
      ...resetStatus(),
    });
  };
  const openMenu = () => {
    setMenuOpen(true);
    setSlackSignInNeeded(false);
  };
  const closeMenu = () => {
    setMenuOpen(false);
    setQuery("");
    setPendingGitlabUsername(null);
  };
  const onPick = (option: ToOption | null) => {
    if (option === null) return;
    if (option.slackUserId === null) {
      setQuery(option.name);
      setPendingGitlabUsername(option.gitlabUsername ?? null);
      setMenuOpen(true);
      return;
    }
    const gitlabUsername = option.gitlabUsername ?? pendingGitlabUsername;
    chooseReviewer({
      slackUserId: option.slackUserId,
      name: option.name,
      ...(gitlabUsername ? { gitlabUsername } : {}),
    });
    closeMenu();
  };

  const leave = (close: () => void) => {
    if (busy) return;
    flushSync(close);
    document.querySelector<HTMLElement>("[data-review-ask-open]")?.focus();
  };
  const cancel = () => leave(state.discardEditor);

  const submit = async (mode: "send" | "draft") => {
    if (!canSubmit || reviewer === null || sendingRef.current) return;
    sendingRef.current = true;
    updateForm({ status: { kind: "sending", mode } });
    const result = await send({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        prUrl: link.url,
        reviewer,
        where,
        message,
        markReadyFirst: snapshot.isDraft && markReady,
        mode,
        headSha: currentHeadOf(link),
      },
    });
    sendingRef.current = false;
    if (result._tag === "Success") {
      state.settle(result.value);
      return;
    }
    updateForm({ status: failureStatus(result, mode) });
  };

  const onPanelKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented || isInsidePopup(event.target)) return;
    event.preventDefault();
    cancel();
  };
  const onMessageKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    void submit("send");
  };

  const draftConversationUrl =
    where.kind === "thread"
      ? slackOpenUrl({ permalink: where.permalink, channelId: where.channelId })
      : reviewer === null
        ? null
        : slackOpenUrl({ channelId: reviewer.slackUserId });

  const errorText = (current: Extract<ReviewAskStatus, { kind: "error" }>) => {
    const drafting = current.mode === "draft";
    switch (current.reason) {
      case "ready-failed":
        return gt("Couldn't mark {ref} ready, so nothing was sent.", { ref });
      case "slack-user-unresolved":
        return gt("Slack doesn't know this reviewer. Pick them from Slack search.");
      case "disabled":
        return gt("Review asks are off. Turn them on in Settings, Labs.");
      case "slack":
        if (current.detail.length === 0) {
          return drafting ? gt("Slack refused the draft.") : gt("Slack refused the message.");
        }
        return drafting
          ? gt("Slack refused the draft: {detail}", { detail: current.detail })
          : gt("Slack refused the message: {detail}", { detail: current.detail });
      case "draft-exists":
      case "not-found":
      case "other":
        return drafting
          ? gt("Couldn't save the draft. Nothing was saved.")
          : gt("Couldn't send the ask. Nothing went out.");
    }
  };

  const copyButton = (
    <Button
      variant="ghost"
      size="icon-xs"
      aria-label={gt("Copy message")}
      title={gt("Copy message")}
      onClick={() => copyToClipboard(shownMessage, undefined)}
    >
      {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
    </Button>
  );
  const sendLabel = gt("Send now (⌘↵)");

  const footerNote =
    status.kind === "draft-exists" ? (
      <span
        role="alert"
        className="flex min-w-0 flex-1 items-start gap-1.5 text-warning-foreground"
      >
        <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 flex-none" />
        <span>
          {where.kind === "dm" && reviewer !== null
            ? gt(
                "Your messages with {name} already hold a draft. Slack keeps one per conversation, so send this one now or finish the old draft in Slack.",
                { name: firstName(reviewer.name) },
              )
            : gt(
                "That thread already holds a draft. Slack keeps one per conversation, so send this one now or finish the old draft in Slack.",
              )}
        </span>
      </span>
    ) : status.kind === "unknown" ? (
      <span
        role="alert"
        className="flex min-w-0 flex-1 items-start gap-1.5 text-warning-foreground"
      >
        <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 flex-none" />
        <span>
          {status.mode === "draft"
            ? gt(
                "Slack didn't confirm the draft. Check your Slack drafts before you save again, so you don't end up with two.",
              )
            : gt(
                "Slack didn't confirm the send. Check Slack before you send again, so it doesn't go out twice.",
              )}
        </span>
      </span>
    ) : status.kind === "error" ? (
      <span role="alert" className="min-w-0 flex-1 text-destructive-foreground">
        {errorText(status)}
      </span>
    ) : tooLong ? (
      <span role="alert" className="min-w-0 flex-1 text-destructive-foreground">
        {gt("This message is too long. Shorten it to send or save it.")}
      </span>
    ) : (
      <span role="status" className="min-w-0 flex-1 text-secondary-label">
        {status.kind === "sending" ? (
          status.mode === "draft" ? (
            gt("Saving draft…")
          ) : (
            gt("Sending…")
          )
        ) : slackSignInNeeded && !isMenuOpen ? (
          <SlackNotConnectedSentence reason="unauthenticated" command={slackCommand} />
        ) : (
          gt("Sends as you, from your Slack account.")
        )}
      </span>
    );

  const footerActions =
    status.kind === "draft-exists" ? (
      <>
        {copyButton}
        {draftConversationUrl === null ? null : (
          <Button
            variant="ghost"
            size="xs"
            render={<a href={draftConversationUrl} target="_blank" rel="noopener noreferrer" />}
          >
            {gt("Open in Slack")}
            <ArrowUpRightIcon aria-hidden className="size-3.5" />
          </Button>
        )}
        <Button
          size="xs"
          title={sendLabel}
          disabled={!canSubmit}
          onClick={() => void submit("send")}
        >
          {gt("Send instead")}
        </Button>
      </>
    ) : (
      <>
        {copyButton}
        <Button variant="ghost" size="xs" disabled={busy} onClick={cancel}>
          {gt("Cancel")}
        </Button>
        <Button
          variant="ghost"
          size="xs"
          title={gt("Put it in your Slack drafts to finish there")}
          disabled={!canSubmit}
          onClick={() => void submit("draft")}
        >
          {gt("Save as draft")}
        </Button>
        <Button
          size="xs"
          title={sendLabel}
          disabled={!canSubmit}
          onClick={() => void submit("send")}
        >
          {gt("Send", { $context: "verb, sends the review ask in Slack" })}
        </Button>
      </>
    );

  const toLabelId = `${ids}-to-label`;
  const toTriggerId = `${ids}-to`;
  const whereLabelId = `${ids}-where-label`;
  const whereTriggerId = `${ids}-where`;
  const messageId = `${ids}-message`;
  const sourceLabel =
    suggestions.data?.source === "gitlab"
      ? gt("From GitLab approval rules")
      : gt("Suggested by reviewdesk");

  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root
        role="region"
        aria-label={gt("Ask for review")}
        onKeyDown={onPanelKeyDown}
      >
        <ComposerBanner.Row>
          <ComposerBanner.Icon>
            {snapshot.isDraft ? <PullRequestGlyph.draft /> : <PullRequestGlyph.pullRequest />}
          </ComposerBanner.Icon>
          <ComposerBanner.Content>
            <span className="flex-none text-foreground">{gt("Ask for review")}</span>
            <ComposerBanner.Separator />
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              {ref} {snapshot.title}
            </span>
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={gt("Hide the ask")}
              title={gt("Hide the ask")}
              disabled={busy}
              onClick={() => leave(state.hideEditor)}
            >
              <ChevronDownIcon className="size-3.5" />
            </Button>
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
        <div className="grid grid-rows-[1fr] transition-[grid-template-rows,opacity] duration-200 ease-(--ease-drawer) starting:grid-rows-[0fr] starting:opacity-0 motion-reduce:transition-none">
          <div className="min-h-0 overflow-hidden">
            <ComposerBanner.Body className="pe-3">
              <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-2 pt-1.5 pb-2 text-xs">
                <span id={toLabelId} className="text-secondary-label">
                  {gt("To", { $context: "label, the person the review ask goes to" })}
                </span>
                <Combobox<ToOption>
                  items={options}
                  filter={null}
                  value={null}
                  autoHighlight
                  open={isMenuOpen}
                  itemToStringLabel={(option) => option.name}
                  isItemEqualToValue={(a, b) => a.key === b.key}
                  onOpenChange={(open, details) => {
                    if (open) openMenu();
                    else if (details.reason !== "item-press") closeMenu();
                  }}
                  onValueChange={onPick}
                >
                  <ComboboxTrigger
                    id={toTriggerId}
                    aria-labelledby={`${toLabelId} ${toTriggerId}`}
                    aria-busy={suggestionsLoading || undefined}
                    disabled={busy}
                    autoFocus
                    render={<SelectButton size="sm" />}
                  >
                    {reviewer !== null ? (
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="max-w-full shrink-0 truncate text-foreground">
                          {reviewer.name}
                        </span>
                        {reviewerReason === null ? null : (
                          <span className="truncate text-muted-foreground">{reviewerReason}</span>
                        )}
                      </span>
                    ) : suggestionsLoading ? (
                      <span className="text-muted-foreground">{gt("Finding reviewers…")}</span>
                    ) : (
                      <span className="text-placeholder">{gt("Choose a reviewer")}</span>
                    )}
                  </ComboboxTrigger>
                  <ComboboxPopup align="start" className="w-72">
                    <ComboboxSearchInput
                      aria-label={gt("Search people in Slack")}
                      placeholder={gt("Search people in Slack")}
                      value={query}
                      maxLength={SLACK_SEARCH_MAX_LENGTH}
                      onChange={(event) => {
                        setQuery(event.target.value);
                        setPendingGitlabUsername(null);
                      }}
                    />
                    <ComboboxList>
                      {suggestionsLoading ? (
                        <div role="status" className={MENU_NOTE_CLASS}>
                          {gt("Finding reviewers…")}
                        </div>
                      ) : null}
                      {suggestionsFailed ? (
                        <div role="alert" className="flex items-center gap-2 ps-2 text-xs">
                          <span className="min-w-0 flex-1 text-muted-foreground">
                            {gt("Couldn't load suggestions")}
                          </span>
                          <Button variant="ghost" size="xs" onClick={suggestions.refresh}>
                            {gt("Retry")}
                          </Button>
                        </div>
                      ) : null}
                      {suggestedOptions.length > 0 ? (
                        <div role="presentation" className={GROUP_LABEL_CLASS}>
                          {sourceLabel}
                        </div>
                      ) : null}
                      {suggestedOptions.map((option) => (
                        <ToItem key={option.key} option={option} reviewer={reviewer} />
                      ))}
                      {searchQuery.length > 0 && slackOptions.length > 0 ? (
                        <div role="presentation" className={GROUP_LABEL_CLASS}>
                          {gt("In Slack")}
                        </div>
                      ) : null}
                      {slackOptions.map((option) => (
                        <ToItem key={option.key} option={option} reviewer={reviewer} />
                      ))}
                      {searchQuery.length === 0 ? null : searchUnauthenticated ? (
                        <div role="alert" className={MENU_NOTE_CLASS}>
                          <SlackNotConnectedSentence
                            reason="unauthenticated"
                            command={slackCommand}
                          />
                        </div>
                      ) : search.error !== null ? (
                        <div role="alert" className={MENU_NOTE_CLASS}>
                          {gt("Couldn't search Slack")}
                        </div>
                      ) : search.data === null ? (
                        <div role="status" className={MENU_NOTE_CLASS}>
                          {gt("Searching Slack…")}
                        </div>
                      ) : search.data.length === 0 ? (
                        <div role="status" className={MENU_NOTE_CLASS}>
                          {gt("No one in Slack matches")}
                        </div>
                      ) : null}
                    </ComboboxList>
                  </ComboboxPopup>
                </Combobox>
                <span id={whereLabelId} className="text-secondary-label">
                  {gt("Where", { $context: "label, the Slack conversation the ask goes to" })}
                </span>
                <Select
                  value={whereKey(selectedWhere.where)}
                  disabled={busy}
                  onValueChange={(key) => {
                    const option = whereOptions.find(
                      (candidate) => whereKey(candidate.where) === key,
                    );
                    if (option === undefined) return;
                    updateForm({ where: option.where, whereLabel: option.label, ...resetStatus() });
                  }}
                >
                  <SelectTrigger
                    id={whereTriggerId}
                    size="sm"
                    aria-labelledby={`${whereLabelId} ${whereTriggerId}`}
                  >
                    <SelectValue>
                      {() => (
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="max-w-full shrink-0 truncate text-foreground">
                            {selectedWhere.name}
                          </span>
                          <span className="truncate text-muted-foreground">
                            {selectedWhere.detail}
                          </span>
                        </span>
                      )}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    {whereOptions.map((option) => (
                      <SelectItem key={whereKey(option.where)} value={whereKey(option.where)}>
                        <span className="flex min-w-0 flex-col">
                          <span className="truncate">{option.name}</span>
                          <span className="truncate text-xs text-muted-foreground">
                            {option.detail}
                          </span>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <label htmlFor={messageId} className="self-start pt-1.5 text-secondary-label">
                  {gt("Message", { $context: "label, the text of the review ask" })}
                </label>
                <Textarea
                  id={messageId}
                  value={shownMessage}
                  spellCheck={false}
                  disabled={busy}
                  onChange={(event) => {
                    const typed = event.target.value;
                    updateForm({
                      // The text names this reviewer, so later suggestions must not swap them.
                      picked: reviewer,
                      message:
                        shownMention === null ? typed : typed.replaceAll(shownMention, mention!),
                      ...resetStatus(),
                    });
                  }}
                  onKeyDown={onMessageKeyDown}
                />
                {snapshot.isDraft ? (
                  <>
                    <span />
                    <label className="inline-flex w-fit cursor-pointer items-center gap-2 text-secondary-label">
                      <Checkbox
                        checked={markReady}
                        disabled={busy}
                        onCheckedChange={(checked) => updateForm({ markReady: checked === true })}
                      />
                      {gt("Mark {ref} ready first", { ref })}
                    </label>
                  </>
                ) : null}
              </div>
              <div className="flex items-center gap-2 border-t border-border/60 py-1.5 text-xs">
                {footerNote}
                <span className="flex flex-none items-center gap-1">{footerActions}</span>
              </div>
            </ComposerBanner.Body>
          </div>
        </div>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

function ToItem({ option, reviewer }: { option: ToOption; reviewer: Reviewer | null }) {
  const gt = useGT();
  const selected = option.slackUserId !== null && option.slackUserId === reviewer?.slackUserId;
  return (
    <ComboboxItem value={option} selectedFill={false} className="items-start">
      <span className="mt-0.5 flex size-4 flex-none items-center justify-center">
        {selected ? <CheckIcon className="size-3.5" /> : null}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{option.name}</span>
        {option.slackUserId === null ? (
          <span className="truncate text-xs text-muted-foreground">{gt("Pick in Slack")}</span>
        ) : option.detail.length > 0 ? (
          <span className="truncate text-xs text-muted-foreground">{option.detail}</span>
        ) : null}
      </span>
    </ComboboxItem>
  );
}
