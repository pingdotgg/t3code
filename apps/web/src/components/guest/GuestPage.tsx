import { APP_DISPLAY_NAME } from "~/branding";
import { useBroadcastModeEnabled } from "~/hooks/useBroadcastMode";
import {
  GUEST_ACTION_ROUTE,
  guestSharePermission,
  formatGuestAttributedMessage,
  type GuestSharePermission,
  GUEST_HISTORY_ROUTE,
  GUEST_NAME_MAX_LENGTH,
  GUEST_ROUTE_PREFIX,
  GUEST_SHARE_PARAM,
  GuestMessageId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type GuestAction,
  type GuestActionRequest,
  type GuestShareId,
  type ProviderApprovalDecision,
  type RunId,
  type RuntimeRequestId,
  type GuestRedeemRequest,
  type GuestShareView,
  OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadProjection,
  type ThreadGuestMessage,
  type ThreadGuestMessageStatus,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  isPasteAsTextShortcut,
  nextPastedTextFileName,
  pastedTextDisposition,
  wouldTextPasteExceedLimit,
} from "@t3tools/client-runtime/text-paste";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { derivePendingApprovals, derivePendingUserInputs } from "~/session-logic";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import {
  EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
  nextEarlierHistoryContinuationBudget,
} from "@t3tools/client-runtime/state/thread-history-merge";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { ArrowUpIcon, PaperclipIcon, SquareIcon, XIcon } from "lucide-react";
import {
  lazy,
  Suspense,
  useEffect,
  useReducer,
  useRef,
  useState,
  type ReactNode,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { getMessages, msg, T, useGT, useMessages, type Msg } from "gt-react";

import type { ToolCallDiffTarget } from "~/diffPanelStore";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useTheme } from "~/hooks/useTheme";
import { cn, isMacPlatform } from "~/lib/utils";
import { markdownProseDirection, textDirection } from "~/textDirection";
import { ComposerControl, ComposerControlIcon } from "../chat/ComposerControl";
import type { ExpandedImagePreview } from "../chat/ExpandedImagePreview";
import { GuestMessageAttachments } from "../chat/GuestMessageAttachments";
import { HostImageUrlContext } from "../chat/hostImageUrl";
import { PierreEntryIcon } from "../chat/PierreEntryIcon";
import { GuestMessageName, guestBubbleClassName } from "../chat/guestMessageStyle";
import type { MessagesTimelineHistoryControls } from "../chat/MessagesTimeline";
import { ReadOnlyThreadTimeline } from "../chat/ReadOnlyThreadTimeline";
import { getComposerPromptLengthValidationMessage } from "../chat/composerSubmission";
import { GuestThreadControls } from "./GuestThreadControls";
import { GuestQueuedRuns } from "./GuestQueuedRuns";
import { GuestQuestion } from "./GuestQuestion";
import { Badge } from "../ui/badge";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { OwnerMessageAuthorContext } from "../chat/TimelineRowParts";
import type { TimelineRow } from "../chat/timelineRowContext";
import { GuestHtmlRender } from "./GuestHtmlRender";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  applyGuestStreamEvent,
  formatGuestExpiry,
  guestAttachmentUrl,
  guestMediaUrl,
  createGuestAttachmentUrls,
  guestFilesProblem,
  initialGuestStreamState,
  inviteShareId,
  type GuestStreamState,
  parseGuestStreamEvent,
  unplacedGuestMessages,
} from "./guestStream.logic";
import { useGuestSkillMenu } from "./useGuestSkillMenu";
import { guestTurnItemSource } from "./guestTurnItemSource";

const GuestDiff = lazy(() => import("./GuestDiff"));

interface GuestEntry {
  /** Unspent invite from the URL hash, if this load came from a link. */
  readonly credential: string | null;
  readonly shareId: string | null;
}

let capturedEntry: GuestEntry | null = null;

// A reload keeps the tab's session, so it keeps which messages still wait for a row too.
const AWAITING_ROWS_KEY = "t3:guest-awaiting-rows";
const AWAITING_ROWS_LIMIT = 50;

function readAwaitingRowIds(): ReadonlySet<GuestMessageId> {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(AWAITING_ROWS_KEY) ?? "[]");
    return new Set(
      Array.isArray(stored)
        ? stored.filter((id) => typeof id === "string").map((id) => GuestMessageId.make(id))
        : [],
    );
  } catch {
    return new Set();
  }
}

function writeAwaitingRowIds(ids: ReadonlySet<GuestMessageId>) {
  try {
    sessionStorage.setItem(AWAITING_ROWS_KEY, JSON.stringify([...ids].slice(-AWAITING_ROWS_LIMIT)));
  } catch {}
}

/**
 * The invite credential travels in the URL hash so it never reaches a server log. It is read
 * once and removed from history, so it lives only in memory. Opening the page never redeems it:
 * only submitting a name does, so a reload before that leaves the link usable.
 */
function takeGuestEntry(): GuestEntry {
  if (capturedEntry === null) {
    // A malformed fragment is an invalid link, not a crash.
    let credential = "";
    try {
      credential = decodeURIComponent(window.location.hash.slice(1)).trim();
    } catch {}
    const shareId =
      credential !== ""
        ? inviteShareId(credential)
        : new URLSearchParams(window.location.search).get(GUEST_SHARE_PARAM);
    // The share stays in the URL, so a reload or bookmark finds this browser's session for it.
    window.history.replaceState(
      window.history.state,
      "",
      shareId === null
        ? window.location.pathname
        : `${window.location.pathname}?${GUEST_SHARE_PARAM}=${encodeURIComponent(shareId)}`,
    );
    capturedEntry = { credential: credential === "" ? null : credential, shareId };
  }
  return capturedEntry;
}

const decodeErrorBody = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }));
const decodeHistoryPage = Schema.decodeUnknownOption(
  Schema.toCodecJson(OrchestrationV2ThreadHistoryPage),
);

/** Resolves to the page, or to a message the guest can read. */
async function fetchGuestHistoryPage(
  shareId: string,
  cursor: string,
): Promise<OrchestrationV2ThreadHistoryPage | string> {
  const m = await getMessages();
  const failed = m(msg("Could not load earlier turns. Try again."));
  try {
    const response = await fetch(
      `${GUEST_HISTORY_ROUTE}?${GUEST_SHARE_PARAM}=${encodeURIComponent(shareId)}&cursor=${encodeURIComponent(cursor)}&compactIds=1&compactItemBodies=1`,
    );
    const json: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      return Option.match(decodeErrorBody(json), {
        onNone: () => failed,
        onSome: ({ message }) => message,
      });
    }
    return Option.getOrElse(decodeHistoryPage(json), () => failed);
  } catch {
    return m(msg("Could not reach the server."));
  }
}

/** Resolves to null on success, or to a message the guest can read. */
async function postGuest(
  path: `${typeof GUEST_ROUTE_PREFIX}/${string}`,
  body: typeof GuestRedeemRequest.Encoded | GuestActionRequest | FormData,
): Promise<string | null> {
  const m = await getMessages();
  try {
    const response = await fetch(
      path,
      body instanceof FormData
        ? { method: "POST", body }
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
    );
    if (response.ok) return null;
    const json: unknown = await response.json().catch(() => null);
    return Option.match(decodeErrorBody(json), {
      onNone: () => m(msg("Something went wrong. Try again.")),
      onSome: ({ message }) => message,
    });
  } catch {
    return m(msg("Could not reach the server."));
  }
}

function postGuestAction(shareId: GuestShareId, action: GuestAction): Promise<string | null> {
  return postGuest(`${GUEST_ACTION_ROUTE}?${GUEST_SHARE_PARAM}=${encodeURIComponent(shareId)}`, {
    ...action,
    shareId,
  });
}

const STATUS_LABEL: Record<ThreadGuestMessageStatus, string | Msg> = {
  pending: msg("Waiting for approval"),
  sent: msg({ context: "message status" })`Sent`,
  dismissed: msg("Not sent"),
};

/** Same column as the owner's timeline, so both views wrap text at the same width. */
const LANE = "chat-content-lane px-4";

type GuestAccess = "checking" | "session" | "name" | "none";

export function GuestPage() {
  const gt = useGT();
  const [{ credential, shareId }] = useState(takeGuestEntry);
  // A browser that already joined this share goes straight back in, even from the spent link.
  // Without an invite credential in the hash, skip `/session` and let `/stream` validate directly.
  const [access, setAccess] = useState<GuestAccess>(
    shareId === null ? "none" : credential === null ? "session" : "checking",
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches whether this browser already has a guest session and ignores the answer after cleanup
  useEffect(() => {
    if (shareId === null || credential === null) return;
    let live = true;
    void fetch(`${GUEST_ROUTE_PREFIX}/session?${GUEST_SHARE_PARAM}=${encodeURIComponent(shareId)}`)
      .then(
        (response): GuestAccess => (response.ok ? "session" : "name"),
        // Offline: an invite still needs the name form.
        (): GuestAccess => "name",
      )
      .then((next) => {
        if (live) setAccess(next);
      });
    return () => {
      live = false;
    };
  }, [credential, shareId]);
  // Pasting another guest link into this tab changes only the hash, which does not reload the
  // page; reload so the new invite is read instead of the one already captured.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hashchange listener reloads the page when another guest link is pasted into this tab
  useEffect(() => {
    const onHashChange = () => {
      if (window.location.hash !== "") window.location.reload();
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  return (
    <div className="flex h-dvh flex-col bg-background text-foreground">
      {access === "checking" ? (
        <Notice title={gt`Connecting...`} />
      ) : access === "name" && credential !== null ? (
        <NameForm
          credential={credential}
          onJoined={() => {
            // The invite is spent; a remount must open the session, not the name form again.
            capturedEntry = { credential: null, shareId };
            setAccess("session");
          }}
        />
      ) : access === "session" && shareId !== null ? (
        <GuestSession shareId={shareId} />
      ) : (
        <Notice
          title={gt`This link has ended or is not valid`}
          detail={gt`Ask the owner for a new link. Each link works in one browser.`}
        />
      )}
    </div>
  );
}

function GuestSession({ shareId }: { readonly shareId: string }) {
  const m = useMessages();
  const gt = useGT();
  const [stream, dispatch] = useReducer(applyGuestStreamEvent, null, () => ({
    ...initialGuestStreamState,
    awaitingRowIds: readAwaitingRowIds(),
  }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists the awaiting row ids to sessionStorage so a reload keeps them
  useEffect(() => writeAwaitingRowIds(stream.awaitingRowIds), [stream.awaitingRowIds]);
  // EventSource closes for good only on a non-200 response, which the guest routes send for a
  // missing, invalid, or ended session. Network drops reconnect on their own.
  const [rejected, setRejected] = useState(false);

  const [historyLoad, setHistoryLoad] = useState<{
    readonly cursor: string;
    readonly error: string | null;
  } | null>(null);
  const snapshotGenRef = useRef(0);
  const historyCursor = stream.historyCursor;
  // A load for an older cursor is stale: a page or a reconnect snapshot moved the cursor on.
  const currentLoad = historyLoad?.cursor === historyCursor ? historyLoad : null;
  const loadingHistory = currentLoad !== null && currentLoad.error === null;
  const historyError = currentLoad?.error ?? null;
  const loadEarlier = async () => {
    if (historyCursor === null || loadingHistory) return;
    const startGen = snapshotGenRef.current;
    let cursor = historyCursor;
    let continuationBudget = EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET;
    while (true) {
      const request = { cursor, error: null };
      setHistoryLoad(request);
      const result = await fetchGuestHistoryPage(shareId, cursor);
      if (snapshotGenRef.current !== startGen) return;
      if (typeof result === "string") {
        setHistoryLoad((current) =>
          current === request ? { ...request, error: result } : current,
        );
        return;
      }
      if (result.hasMoreHistory && result.nextCursor === cursor) {
        const error = m(msg("Could not load earlier turns. Try again."));
        setHistoryLoad((current) => (current === request ? { ...request, error } : current));
        return;
      }
      dispatch({ type: "history-page", cursor, page: result });
      const nextBudget = nextEarlierHistoryContinuationBudget(result, continuationBudget);
      if (nextBudget === null || result.nextCursor === null) {
        setHistoryLoad((current) => (current === request ? null : current));
        return;
      }
      continuationBudget = nextBudget;
      cursor = result.nextCursor;
    }
  };
  const onLoadEarlier = useStableCallback(() => void loadEarlier());
  const historyControls: MessagesTimelineHistoryControls | undefined =
    historyCursor === null
      ? undefined
      : {
          hasMoreHistory: true,
          loading: loadingHistory,
          error: historyError,
          onLoadEarlier,
        };

  const broadcasting = useBroadcastModeEnabled();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sets document.title to the shared thread's title
  useEffect(() => {
    if (stream.view) document.title = broadcasting ? APP_DISPLAY_NAME : stream.view.title;
  }, [broadcasting, stream.view]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the guest EventSource stream and closes it on cleanup
  useEffect(() => {
    const source = new EventSource(
      `${GUEST_ROUTE_PREFIX}/stream?${GUEST_SHARE_PARAM}=${encodeURIComponent(shareId)}&compactTurnItems=1&dedupeBodies=1&compactIds=1&textDeltas=1&compactItemBodies=1&pruneOffWindowMessages=1`,
    );
    source.addEventListener("message", (message) => {
      const event = parseGuestStreamEvent(message.data);
      if (event === null) return;
      if (event.type === "thread" && event.item.kind === "snapshot") {
        snapshotGenRef.current += 1;
        setHistoryLoad(null);
      }
      dispatch(event);
      if (event.type === "ended") source.close();
    });
    source.addEventListener("error", () => {
      if (source.readyState === EventSource.CLOSED) setRejected(true);
    });
    return () => {
      snapshotGenRef.current += 1;
      source.close();
    };
  }, [shareId]);

  if (stream.ended || (rejected && stream.view !== null)) {
    return (
      <Notice title={gt`This link has ended`} detail={gt`The owner stopped sharing this thread.`} />
    );
  }
  if (stream.view !== null) {
    if (stream.projection === null) return <Notice title={gt`Connecting...`} />;
    return (
      <GuestThread
        view={stream.view}
        projection={stream.projection}
        awaitingRowIds={stream.awaitingRowIds}
        historyControls={historyControls}
      />
    );
  }
  if (!rejected) return <Notice title={gt`Connecting...`} />;
  return (
    <Notice
      title={gt`This link has ended or is not valid`}
      detail={gt`Ask the owner for a new link. Each link works in one browser.`}
    />
  );
}

function Notice({ title, detail }: { readonly title: string; readonly detail?: string }) {
  return (
    <div className="m-auto flex max-w-sm flex-col gap-1 p-6 text-center">
      <p className="text-sm font-medium">{title}</p>
      {detail ? <p className="text-xs text-muted-foreground">{detail}</p> : null}
    </div>
  );
}

function NameForm({
  credential,
  onJoined,
}: {
  readonly credential: string;
  readonly onJoined: () => void;
}) {
  const gt = useGT();
  const [name, setName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed === "" || submitting) return;
    setSubmitting(true);
    const failure = await postGuest(`${GUEST_ROUTE_PREFIX}/redeem`, { credential, name: trimmed });
    setSubmitting(false);
    if (failure === null) onJoined();
    else setError(failure);
  };
  return (
    <form className="m-auto flex w-full max-w-xs flex-col gap-3 p-6" onSubmit={submit}>
      <h1 className="text-base font-medium">
        <T>Join a shared thread</T>
      </h1>
      <label className="flex flex-col gap-1.5 text-sm" htmlFor="guest-name">
        {gt`Your name`}
        <Input
          id="guest-name"
          autoFocus
          autoComplete="name"
          dir="auto"
          maxLength={GUEST_NAME_MAX_LENGTH}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      {error !== null ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <Button type="submit" disabled={submitting || name.trim() === ""}>
        <T context="verb, join a shared thread">Join</T>
      </Button>
      <p className="text-xs text-muted-foreground">
        <T>The owner sees your name when you join.</T>
      </p>
    </form>
  );
}

function GuestThread({
  view,
  projection,
  awaitingRowIds,
  historyControls,
}: {
  readonly view: GuestShareView;
  readonly projection: OrchestrationV2ThreadProjection;
  readonly awaitingRowIds: GuestStreamState["awaitingRowIds"];
  readonly historyControls: MessagesTimelineHistoryControls | undefined;
}) {
  const gt = useGT();
  const [diff, setDiff] = useState<ToolCallDiffTarget | null>(null);
  const { shareId, title, expiresAt, messages } = view;
  const permission = guestSharePermission(view);
  const isFull = permission === "full";
  const requests = isFull ? derivePendingThreadRequests(projection) : null;
  const approvals = requests ? derivePendingApprovals(requests.approvals) : [];
  const prompt = requests
    ? derivePendingUserInputs(requests.userInputs).find(
        (input) => input.responseCapability !== "not_resumable" && input.questions.length > 0,
      )
    : undefined;
  const [respondingRequestIds, setRespondingRequestIds] = useState<RuntimeRequestId[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  const onAction = useStableCallback(async (action: GuestAction) => {
    setActionError(null);
    if ("requestId" in action) setRespondingRequestIds((ids) => [...ids, action.requestId]);
    const failure = await postGuestAction(shareId, action);
    if ("requestId" in action) {
      setRespondingRequestIds((ids) => ids.filter((id) => id !== action.requestId));
    }
    setActionError(failure);
    return failure === null;
  });
  const respondToApproval = useStableCallback(
    (requestId: RuntimeRequestId, decision: ProviderApprovalDecision, feedback?: string) =>
      onAction({
        type: "approval.respond",
        requestId,
        decision,
        ...(feedback === undefined ? {} : { feedback }),
      }),
  );

  // Files load through the guest route.
  const [attachmentUrls] = useState(() => createGuestAttachmentUrls(shareId));
  // Expanded rows read detail and command output through the guest routes.
  const [turnItemSource] = useState(() => guestTurnItemSource(shareId));
  const openFile = useStableCallback((file: { readonly id: string }) =>
    openInNewTab(guestAttachmentUrl(shareId, file.id)),
  );
  const hostImageUrl = useStableCallback((path: string) => guestMediaUrl(shareId, path));
  const renderHtmlRender = useStableCallback(
    (row: Extract<TimelineRow, { kind: "html-render" }>) => (
      <GuestHtmlRender itemId={row.id} reference={row.htmlRender} shareId={shareId} />
    ),
  );
  return (
    <OwnerMessageAuthorContext
      value={gt({ context: "author of the thread owner's messages, on the guest page" })`Owner`}
    >
      <header className="flex shrink-0 items-center gap-3 border-b border-border px-4 py-2.5">
        <h1 className="min-w-0 flex-1 truncate text-sm font-medium" dir={textDirection(title)}>
          {title}
        </h1>
        {isFull || permission === "view" ? (
          <Badge variant="secondary">{isFull ? <T>Full access</T> : <T>View only</T>}</Badge>
        ) : null}
        {expiresAt !== null ? <ExpiryLabel expiresAt={expiresAt} /> : null}
      </header>
      <HostImageUrlContext value={hostImageUrl}>
        <ReadOnlyThreadTimeline
          // No ":" so the timeline finds no environment thread behind the key.
          threadKey={`guest-${shareId}`}
          projection={projection}
          historyControls={historyControls}
          turnItemSource={turnItemSource}
          attachmentUrls={attachmentUrls}
          onImageExpand={openExpandedImage}
          onFileOpen={openFile}
          renderHtmlRender={renderHtmlRender}
          {...(isFull
            ? {
                pendingApprovals: approvals,
                respondingRequestIds,
                canOperateThread: true,
                onRespondToApproval: respondToApproval,
                onOpenToolDiff: setDiff,
                awaitingUser: approvals.length > 0 ? "approval" : prompt ? "input" : null,
                awaitingRequestId: approvals[0]?.requestId ?? prompt?.requestId ?? null,
              }
            : {})}
          renderFooter={(items) => {
            if (isFull || permission === "view") return null;
            const unplaced = unplacedGuestMessages(messages, items, awaitingRowIds);
            return unplaced.length === 0 ? null : (
              <ol className="chat-content-lane flex flex-col gap-4 pb-4">
                {unplaced.map((message) => (
                  <li key={message.id}>
                    <UnplacedGuestMessage shareId={shareId} message={message} />
                  </li>
                ))}
              </ol>
            );
          }}
        >
          {({ scrollToEnd, activeRunId }) =>
            permission === "view" ? null : (
              <div className={cn(LANE, "shrink-0 pb-4")}>
                {isFull ? (
                  <GuestQueuedRuns
                    projection={projection}
                    shareId={shareId}
                    activeRunId={activeRunId}
                    onAction={onAction}
                  />
                ) : null}
                {actionError !== null ? (
                  <p role="alert" className="mb-2 text-xs text-destructive">
                    {actionError}
                  </p>
                ) : null}
                <GuestComposer
                  permission={permission}
                  view={view}
                  thread={projection.thread}
                  activeRunId={isFull ? activeRunId : null}
                  onAction={onAction}
                  onSent={scrollToEnd}
                >
                  {prompt ? (
                    <GuestQuestion
                      key={prompt.requestId}
                      threadId={projection.thread.id}
                      prompt={prompt}
                      respondingRequestIds={respondingRequestIds}
                      onAction={onAction}
                    />
                  ) : null}
                </GuestComposer>
              </div>
            )
          }
        </ReadOnlyThreadTimeline>
      </HostImageUrlContext>
      {isFull && diff !== null ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setDiff(null);
          }}
        >
          <DialogPopup className="max-w-5xl">
            <DialogHeader>
              <DialogTitle>{gt`Diff`}</DialogTitle>
            </DialogHeader>
            <DialogPanel>
              <Suspense fallback={gt`Loading tool call diff...`}>
                <GuestDiff source={turnItemSource} target={diff} />
              </Suspense>
            </DialogPanel>
          </DialogPopup>
        </Dialog>
      ) : null}
    </OwnerMessageAuthorContext>
  );
}

function ExpiryLabel({ expiresAt }: { readonly expiresAt: string }) {
  const expired = useDeadlinePassed(Date.parse(expiresAt));
  const nowMinute = useNowMinute();
  const m = useMessages();
  return (
    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
      {expired ? m(msg("Expired")) : formatGuestExpiry(expiresAt, Date.parse(`${nowMinute}Z`), m)}
    </span>
  );
}

const BUBBLE =
  "flex min-w-0 max-w-[80%] flex-col gap-2 rounded-2xl p-3 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]";

const openInNewTab = (url: string) => window.open(url, "_blank", "noopener,noreferrer");
/** Guests have no image viewer; the browser shows the picture in its own tab. */
const openExpandedImage = (preview: ExpandedImagePreview) => {
  const src = preview.images[preview.index]?.src;
  if (src) openInNewTab(src);
};

/** A guest message the owner has not sent yet, or chose not to send. */
function UnplacedGuestMessage({
  shareId,
  message,
}: {
  readonly shareId: GuestShareView["shareId"];
  readonly message: ThreadGuestMessage;
}) {
  // A dismissed message's files are deleted, so only their names remain.
  const served = message.status !== "dismissed";
  const gt = useGT();
  const m = useMessages();
  const url = (attachment: { readonly id: string }) => guestAttachmentUrl(shareId, attachment.id);
  return (
    <div className="flex flex-col items-end gap-1">
      <GuestMessageName name={gt({ context: "the guest's own messages" })`You`} />
      <div
        className={cn(
          BUBBLE,
          guestBubbleClassName(message.status !== "sent"),
          message.status === "dismissed" ? "text-muted-foreground" : "text-message-foreground",
        )}
      >
        <GuestMessageAttachments
          attachments={message.attachments ?? []}
          imageUrl={(attachment) => (served ? url(attachment) : undefined)}
          onOpenImage={(attachment) => openInNewTab(url(attachment))}
          {...(served ? { fileHref: url } : {})}
        />
        {message.text ? <span>{message.text}</span> : null}
      </div>
      <p className="me-1 text-2xs text-muted-foreground">{m(STATUS_LABEL[message.status])}</p>
    </div>
  );
}

interface StagedFile {
  readonly key: string;
  readonly file: File;
}

/** A staged image's thumbnail; its object URL lives as long as the element. */
function StagedImage({ file }: { readonly file: File }) {
  return (
    <img
      alt={file.name}
      className="size-full object-cover"
      ref={(image) => {
        if (!image) return;
        const url = URL.createObjectURL(file);
        image.src = url;
        return () => URL.revokeObjectURL(url);
      }}
    />
  );
}

function GuestComposer({
  permission,
  view,
  thread,
  activeRunId,
  onAction,
  onSent,
  children,
}: {
  readonly view: GuestShareView;
  readonly permission: Exclude<GuestSharePermission, "view">;
  readonly thread: OrchestrationV2ThreadProjection["thread"];
  readonly activeRunId: RunId | null;
  readonly onAction: (action: GuestAction) => Promise<boolean>;
  readonly children: ReactNode;
  /** The guest's own message comes into view even if they had scrolled up, as the owner's does. */
  readonly onSent: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const [text, setText] = useState("");
  const [files, setFiles] = useState<ReadonlyArray<StagedFile>>([]);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const pasteAsTextShortcutUntil = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const nextFileKey = useRef(0);
  const textEdits = useRef(0);
  const { resolvedTheme } = useTheme();
  const { shareId, guestName } = view;
  const attribution =
    permission === "full" ? "" : formatGuestAttributedMessage(permission, guestName, "");
  const maxLength = PROVIDER_SEND_TURN_MAX_INPUT_CHARS - attribution.length;
  const edit = (next: string) => {
    setError(null);
    textEdits.current += 1;
    setText(next);
  };
  const skills = useGuestSkillMenu(
    shareId,
    permission === "approval" ? null : view.model.driver,
    thread.modelSelection.instanceId,
    maxLength,
    text,
    edit,
  );
  const hasContent = text.trim() !== "" || files.length > 0;
  const addFiles = (added: ReadonlyArray<File>) => {
    if (added.length === 0) return;
    const next = [
      ...files,
      ...added.map((file) => ({ key: `staged-${nextFileKey.current++}`, file })),
    ];
    const problem = guestFilesProblem(
      next.map((staged) => staged.file),
      permission,
      m,
    );
    setError(problem);
    if (problem === null) setFiles(next);
  };
  const send = async (queue = false) => {
    if (!hasContent || sending) return;
    const trimmed = text.trim();
    const problem = getComposerPromptLengthValidationMessage(attribution + trimmed, m, locale);
    if (problem !== null) {
      setError(problem);
      return;
    }
    setSending(true);
    const sentFiles = files;
    const sentTextEdit = textEdits.current;
    const form = new FormData();
    form.append("shareId", shareId);
    form.append("text", trimmed);
    if (permission === "full") {
      form.append("modelSelection", JSON.stringify(thread.modelSelection));
      form.append("dispatchMode", queue ? "queue_after_active" : "start_immediately");
      if (queue) form.append("explicitQueue", "true");
      else form.append("deliveryIntent", "auto");
    }
    for (const staged of sentFiles) form.append("file", staged.file, staged.file.name);
    const failure = await postGuest(
      `${GUEST_ROUTE_PREFIX}/messages?${GUEST_SHARE_PARAM}=${encodeURIComponent(shareId)}`,
      form,
    );
    setSending(false);
    setError(failure);
    // Keep anything typed or attached while the request was in flight.
    if (failure === null) {
      onSent();
      if (textEdits.current === sentTextEdit) setText("");
      setFiles((current) => current.filter((staged) => !sentFiles.includes(staged)));
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isPasteAsTextShortcut(event, isMacPlatform(navigator.platform))) {
      pasteAsTextShortcutUntil.current = Date.now() + 1_000;
    }
    if (skills.handleKey(event)) return;
    // Same as the app composer: Enter sends, Shift/Alt+Enter and IME composition are left alone.
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.altKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      if (!event.repeat) void send();
    }
  };
  // As in the app composer: pasted images attach, and other files attach when no text came along.
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const bypassAutoAttachment = Date.now() <= pasteAsTextShortcutUntil.current;
    pasteAsTextShortcutUntil.current = 0;
    const pasted = Array.from(event.clipboardData.files);
    const hasImage = pasted.some((file) => file.type.startsWith("image/"));
    const plainText = event.clipboardData.getData("text/plain");
    if ((hasImage && !bypassAutoAttachment) || (pasted.length > 0 && plainText === "")) {
      event.preventDefault();
      addFiles(pasted);
      return;
    }
    const { selectionStart, selectionEnd } = event.currentTarget;
    const disposition = pastedTextDisposition({
      text: plainText,
      canAttach: true,
      bypassAutoAttachment,
      wouldExceedInputLimit: wouldTextPasteExceedLimit({
        valueLength: text.length,
        selection: { start: selectionStart, end: selectionEnd },
        textLength: plainText.length,
        maxLength,
      }),
    });
    if (disposition === "attachment") {
      event.preventDefault();
      const name = nextPastedTextFileName(files.map(({ file }) => file.name));
      addFiles([new File([plainText], name, { type: "text/plain" })]);
    }
  };
  // Keep the message draft while the question temporarily takes its place.
  if (children) return children;
  return (
    <form
      className="relative flex flex-col gap-2 rounded-3xl border border-border bg-card px-4 pt-3 pb-2.5 shadow-composer dark:shadow-composer-dark"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        if (event.dataTransfer.files.length === 0) return;
        event.preventDefault();
        addFiles(Array.from(event.dataTransfer.files));
      }}
    >
      {files.length > 0 ? (
        <ul
          className="flex max-h-[25dvh] flex-wrap gap-2 overflow-y-auto"
          aria-label={gt`Attached files`}
        >
          {files.map((staged) => (
            <li
              key={staged.key}
              className="flex h-14 min-w-0 items-center gap-2 overflow-hidden rounded-lg border border-border/80 bg-background/70 pe-1"
            >
              {staged.file.type.startsWith("image/") ? (
                <span className="size-14 shrink-0">
                  <StagedImage file={staged.file} />
                </span>
              ) : (
                <span className="flex min-w-0 items-center gap-2 ps-2 text-sm">
                  <PierreEntryIcon pathValue={staged.file.name} kind="file" theme={resolvedTheme} />
                  <span className="max-w-40 truncate" dir={textDirection(staged.file.name)}>
                    {staged.file.name}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {formatAttachmentSize(staged.file.size, m, locale)}
                  </span>
                </span>
              )}
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Remove ${{ name: staged.file.name }}`}
                onClick={() => {
                  setError(null);
                  setFiles((current) => current.filter((candidate) => candidate !== staged));
                }}
              >
                <XIcon />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {skills.menu}
      <textarea
        {...skills.inputProps}
        dir={markdownProseDirection(text)}
        aria-label={gt({ context: "message input" })`Message`}
        placeholder={gt({ context: "message input" })`Message`}
        rows={2}
        value={text}
        onBlur={() => {
          pasteAsTextShortcutUntil.current = 0;
          skills.inputProps.onBlur();
        }}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        className="max-h-60 min-h-12 w-full resize-none bg-transparent text-sm outline-none field-sizing-content placeholder:text-placeholder"
      />
      {error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-1">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          aria-label={gt`Files to attach`}
          onChange={(event) => {
            addFiles(Array.from(event.target.files ?? []));
            // The same file can be picked again after it is removed.
            event.target.value = "";
          }}
        />
        <ComposerControl
          aria-label={gt`Attach files`}
          onClick={() => fileInputRef.current?.click()}
        >
          <ComposerControlIcon icon={PaperclipIcon} />
        </ComposerControl>
        {skills.button}
        <GuestThreadControls view={view} thread={thread} onAction={onAction} />
        <p
          className={
            permission === "full"
              ? "order-last flex-[0_0_100%] text-xs text-muted-foreground"
              : "min-w-0 flex-1 text-xs text-muted-foreground max-sm:order-last max-sm:flex-[0_0_100%]"
          }
        >
          {permission === "approval" ? (
            <T>The owner approves each message</T>
          ) : (
            <T>Messages go directly to the agent.</T>
          )}
        </p>
        <div className="ms-auto flex items-center gap-2">
          {activeRunId !== null && hasContent ? (
            <Button
              type="button"
              variant="outline"
              disabled={sending}
              onClick={() => void send(true)}
            >
              <T>Queue</T>
            </Button>
          ) : null}
          {activeRunId === null || hasContent ? (
            <button
              type="submit"
              aria-label={gt({ context: "verb, sends the message" })`Send`}
              disabled={sending || !hasContent}
              className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-message-action text-message-action-foreground shadow-xs hover:bg-message-action-hover focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-64"
            >
              <ArrowUpIcon aria-hidden className="size-4" />
            </button>
          ) : null}
          {activeRunId !== null ? (
            <button
              type="button"
              aria-label={gt`Stop`}
              disabled={stopping}
              onClick={() => {
                setStopping(true);
                void onAction({
                  type: "run.interrupt",
                  runId: activeRunId,
                  holdQueue: true,
                }).then(
                  () => setStopping(false),
                  () => setStopping(false),
                );
              }}
              className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-destructive/90 text-white shadow-xs shadow-destructive/24 transition-colors duration-150 hover:bg-destructive focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-64"
            >
              <SquareIcon aria-hidden className="size-3 fill-current" />
            </button>
          ) : null}
        </div>
      </div>
    </form>
  );
}
