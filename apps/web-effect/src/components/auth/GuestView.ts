import { markdownProseDirection, textDirection } from "@t3tools/shared/textDirection";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Head from "effect/ui/Head";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  GUEST_ATTACHMENT_ROUTE,
  GUEST_MESSAGE_MAX_LENGTH,
  GUEST_NAME_MAX_LENGTH,
  GUEST_SHARE_PARAM,
  type ThreadGuestMessage,
} from "@t3tools/contracts/guestShare";
import { GuestStreamEvent } from "@t3tools/contracts/guestStream";
import {
  OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { GuestMessageId, GuestShareId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import {
  EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
  nextEarlierHistoryContinuationBudget,
} from "@t3tools/client-runtime/state/thread-history-merge";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { storedSessionJson } from "../../lib/storage.ts";

import { PageLocation } from "../../services/connection/platform.ts";
import * as OnboardingApi from "../../services/OnboardingApi.ts";
import { Alert, Button, Input, Spinner, Textarea } from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import { APP_NAME } from "../../lib/appName.ts";
import { ThreadTimeline } from "../thread/ThreadTimeline.ts";
import { projectThreadSnapshot, type ThreadRow } from "../../domain/thread/timeline.ts";
import {
  applyGuestStreamEvent,
  formatGuestExpiry,
  guestFilesProblem,
  initialGuestStreamState,
  inviteShareId,
  unplacedGuestMessages,
  type GuestStreamState,
} from "./guestStream.ts";
import { AppClock, appClockMs } from "../../lib/appClock.ts";

const decodeGuestShareId = Schema.decodeOption(GuestShareId);

// apps/web's key: the guest's messages still waiting for a transcript row survive a reload.
const AWAITING_ROWS_LIMIT = 50;
const awaitingRowsStore = storedSessionJson("t3:guest-awaiting-rows", Schema.Array(GuestMessageId));

/** Where the page found its share: the URL, or a caller (an embedding page or a test). */
const GuestEntry = Schema.Struct({
  shareId: Schema.NullOr(GuestShareId),
  credential: Schema.NullOr(Schema.String),
});

/** The reduced stream; never serialized (restore is off). */
const StreamState = Schema.declare(
  (input: unknown): input is GuestStreamState =>
    typeof input === "object" && input !== null && "awaitingRowIds" in input,
);
const StagedFile = Schema.instanceOf(File);

export const GuestModel = Schema.Struct({
  access: Schema.Literals(["checking", "name", "session", "none"]),
  shareId: Schema.NullOr(GuestShareId),
  /** The unspent invite from the URL hash; it lives only in memory. */
  credential: Schema.NullOr(Schema.String),
  name: Schema.String,
  joinError: Schema.NullOr(Schema.String),
  stream: StreamState,
  rejected: Schema.Boolean,
  historyError: Schema.NullOr(Schema.String),
  text: Schema.String,
  /** Counts edits to `text`, so a send keeps text retyped while it was in flight, even the same. */
  textEdits: Schema.Number,
  /** `textEdits` when the send in flight started. */
  sentTextEdits: Schema.Number,
  files: Schema.Array(StagedFile),
  sendError: Schema.NullOr(Schema.String),
  /** A send is in flight; Enter in the composer sends nothing more until it settles. */
  sending: Schema.Boolean,
  /** The clock the expiry reads; null until it first ticks, when the view reads the time. */
  nowMs: Schema.NullOr(Schema.Number),
  atBottom: Schema.Boolean,
  scrollRequest: Schema.Struct({ rowId: Schema.NullOr(Schema.String), nonce: Schema.Number }),
});
export type GuestModel = typeof GuestModel.Type;

const HistoryBudget = Schema.Struct({
  pages: Schema.Number,
  items: Schema.Number,
  bytes: Schema.Number,
});

export const GuestMessage = UiSchema.TaggedEnum({
  CompletedReadEntry: {
    shareId: Schema.NullOr(GuestShareId),
    credential: Schema.NullOr(Schema.String),
    hasSession: Schema.Boolean,
  },
  UpdatedName: { value: Schema.String },
  SubmittedName: {},
  SucceededRedeem: {},
  FailedRedeem: { message: Schema.String },
  ReceivedStreamEvent: { event: GuestStreamEvent },
  RejectedStream: {},
  PressedLoadEarlier: {},
  SucceededLoadEarlier: {
    cursor: Schema.String,
    page: OrchestrationV2ThreadHistoryPage,
    budget: HistoryBudget,
  },
  FailedLoadEarlier: { message: Schema.String },
  UpdatedText: { value: Schema.String },
  ChoseFiles: { files: Schema.Array(StagedFile) },
  PressedRemoveFile: { index: Schema.Number },
  SubmittedMessage: {},
  SucceededSend: { sent: Schema.Number },
  FailedSend: { message: Schema.String },
  ChangedScrollPosition: { atBottom: Schema.Boolean },
  PressedScrollToBottom: {},
  TickedClock: { nowMs: Schema.Number },
});
type GuestMessage = typeof GuestMessage.Type;

/**
 * The invite travels in the URL hash so it never reaches a server log. It is read once and
 * removed from history; the share stays in the query, so a reload finds this browser's session.
 */
export class ReadGuestEntry extends Command.Service<ReadGuestEntry>()("guest/ReadGuestEntry", {
  args: { entry: Schema.NullOr(GuestEntry) },
  success: GuestMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* OnboardingApi.OnboardingApi;
      const page = yield* PageLocation;
      return ({ entry: given }) =>
        Effect.gen(function* () {
          const href = yield* page.href;
          const entry =
            given ??
            (yield* Effect.sync(() => {
              const location = new URL(href);
              let credential = "";
              try {
                credential = decodeURIComponent(location.hash.slice(1)).trim();
              } catch {
                credential = "";
              }
              const rawShareId =
                credential !== ""
                  ? inviteShareId(credential)
                  : new URLSearchParams(location.search).get(GUEST_SHARE_PARAM);
              // The share id arrives in the page's URL.
              const shareId =
                rawShareId === null ? null : Option.getOrNull(decodeGuestShareId(rawShareId));
              globalThis.history?.replaceState(
                globalThis.history.state,
                "",
                shareId === null
                  ? location.pathname
                  : `${location.pathname}?${GUEST_SHARE_PARAM}=${encodeURIComponent(shareId)}`,
              );
              return { credential: credential === "" ? null : credential, shareId };
            }));
          // Without an invite to redeem, the stream checks the session itself.
          const hasSession =
            entry.shareId === null
              ? false
              : entry.credential === null || (yield* api.guestSession(entry.shareId));
          return GuestMessage.CompletedReadEntry({ ...entry, hasSession });
        });
    }),
  );
}

class RedeemInvite extends Command.Service<RedeemInvite>()("guest/RedeemInvite", {
  args: { credential: Schema.String, name: Schema.String },
  success: GuestMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      OnboardingApi.OnboardingApi,
      (api) =>
        ({ credential, name }) =>
          api.guestRedeem({ credential, name }).pipe(
            Effect.match({
              onSuccess: () => GuestMessage.SucceededRedeem(),
              onFailure: (error) => GuestMessage.FailedRedeem({ message: error.message }),
            }),
          ),
    ),
  );
}

export class LoadEarlierTurns extends Command.Service<LoadEarlierTurns>()(
  "guest/LoadEarlierTurns",
  {
    args: { shareId: GuestShareId, cursor: Schema.String, budget: HistoryBudget },
    success: GuestMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      OnboardingApi.OnboardingApi,
      (api) =>
        ({ shareId, cursor, budget }) =>
          api.guestHistory({ shareId, cursor }).pipe(
            Effect.match({
              onSuccess: (page) => GuestMessage.SucceededLoadEarlier({ cursor, page, budget }),
              onFailure: (error) => GuestMessage.FailedLoadEarlier({ message: error.message }),
            }),
          ),
    ),
  );
}

export class SendGuestMessage extends Command.Service<SendGuestMessage>()(
  "guest/SendGuestMessage",
  {
    args: { shareId: GuestShareId, text: Schema.String, files: Schema.Array(StagedFile) },
    success: GuestMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      OnboardingApi.OnboardingApi,
      (api) =>
        ({ shareId, text, files }) =>
          api.guestSend({ shareId, text, files }).pipe(
            Effect.match({
              onSuccess: () => GuestMessage.SucceededSend({ sent: files.length }),
              onFailure: (error) => GuestMessage.FailedSend({ message: error.message }),
            }),
          ),
    ),
  );
}

// The stream changes the projection's identity only when it changes the thread, so its rows are
// built once per change rather than on every render of the page.
const rowsByProjection = new WeakMap<OrchestrationV2ThreadProjection, ReadonlyArray<ThreadRow>>();
const guestRows = (projection: OrchestrationV2ThreadProjection) => {
  let rows = rowsByProjection.get(projection);
  if (rows === undefined) {
    rows = projectThreadSnapshot(
      projection,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    ).rows;
    rowsByProjection.set(projection, rows);
  }
  return rows;
};

/** As the app composer: Enter sends; Shift/Alt+Enter and IME composition are left alone. */
export const sendsGuestMessage = ({
  key,
  shift,
  alt,
  composing,
}: Pick<Html.KeyPayload, "key" | "shift" | "alt" | "composing">) =>
  key === "Enter" && !shift && !alt && !composing;

const attachmentUrl = (shareId: GuestShareId, id: string) =>
  `${GUEST_ATTACHMENT_ROUTE}?${GUEST_SHARE_PARAM}=${encodeURIComponent(shareId)}&id=${encodeURIComponent(id)}`;

const STATUS_LABEL: Record<ThreadGuestMessage["status"], Marked> = {
  pending: msg("Waiting for approval"),
  sent: msg({ context: "message status" })`Sent`,
  dismissed: msg("Not sent"),
};

/**
 * The page a guest opens from a share link: the thread's real timeline, read only, then the
 * guest's own messages still waiting for the owner, then the guest composer.
 */
export const GuestView = Html.component({
  name: "GuestView",
  props: Schema.Struct({
    theme: Schema.optional(Schema.Literals(["dark", "light"])),
    entry: Schema.optional(GuestEntry),
    /** Labs Broadcast mode, which keeps the shared thread's title out of the tab. */
    broadcasting: Schema.optional(Schema.Boolean),
  }),
  model: GuestModel,
  message: GuestMessage,
  restore: false,
  reads: { now: AppClock, i18n: I18n },
})
  .make({
    init: ($) =>
      $.set({
        access: "checking",
        shareId: null,
        credential: null,
        name: "",
        joinError: null,
        stream: {
          ...initialGuestStreamState,
          awaitingRowIds: new Set(awaitingRowsStore.readOr([])),
        },
        rejected: false,
        historyError: null,
        text: "",
        textEdits: 0,
        sentTextEdits: 0,
        files: [],
        sendError: null,
        sending: false,
        nowMs: null,
        atBottom: true,
        scrollRequest: { rowId: null, nonce: 0 },
      }).run(ReadGuestEntry.make({ entry: $.props.entry ?? null })),
    update: {
      CompletedReadEntry: ($, { shareId, credential, hasSession }) =>
        $.evolve({
          shareId,
          credential,
          // A browser that already joined this share goes straight back in, even from a spent link.
          access:
            shareId === null
              ? "none"
              : hasSession
                ? "session"
                : credential !== null
                  ? "name"
                  : "none",
        }),
      UpdatedName: ($, { value }) => $.evolve({ name: value, joinError: null }),
      SubmittedName: ($) => {
        const name = $.model.name.trim();
        const credential = $.model.credential;
        if (name === "" || credential === null) return $.model;
        return $.run(RedeemInvite.make({ credential, name }));
      },
      // The invite is spent; a remount must open the session, not the name form again.
      SucceededRedeem: ($) => $.evolve({ access: "session", credential: null }),
      FailedRedeem: ($, { message }) => $.evolve({ joinError: message }),
      ReceivedStreamEvent: ($, { event }) => {
        const stream = applyGuestStreamEvent($.model.stream, event);
        return stream.awaitingRowIds === $.model.stream.awaitingRowIds
          ? $.evolve({ stream })
          : $.evolve({ stream }).run(
              awaitingRowsStore.save([...stream.awaitingRowIds].slice(-AWAITING_ROWS_LIMIT)),
            );
      },
      RejectedStream: ($) => $.evolve({ rejected: true }),
      PressedLoadEarlier: ($) => {
        const cursor = $.model.stream.historyCursor;
        const shareId = $.model.shareId;
        if (cursor === null || shareId === null) return $.model;
        return $.evolve({ historyError: null }).run(
          LoadEarlierTurns.make({
            shareId,
            cursor,
            budget: EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
          }),
        );
      },
      // apps/web: one press keeps reading pages until it reaches the earlier user message.
      SucceededLoadEarlier: ($, { cursor, page, budget }) => {
        const shareId = $.model.shareId;
        // A snapshot since the request moved the cursor on; this page is stale.
        if (shareId === null || $.model.stream.historyCursor !== cursor) return $.model;
        if (page.hasMoreHistory && page.nextCursor === cursor) {
          const m = messagesFor($.reads.i18n.locale);
          return $.evolve({ historyError: m(msg("Could not load earlier turns. Try again.")) });
        }
        const step = $.evolve({
          stream: (stream) => applyGuestStreamEvent(stream, { type: "history-page", cursor, page }),
        });
        const next = nextEarlierHistoryContinuationBudget(page, budget);
        return next === null || page.nextCursor === null
          ? step
          : step.run(LoadEarlierTurns.make({ shareId, cursor: page.nextCursor, budget: next }));
      },
      FailedLoadEarlier: ($, { message }) => $.evolve({ historyError: message }),
      UpdatedText: ($, { value }) => $.evolve({ text: value, textEdits: (edits) => edits + 1 }),
      ChoseFiles: ($, { files }) => {
        if (files.length === 0) return $.model;
        const next = [...$.model.files, ...files];
        const problem = guestFilesProblem(next, messagesFor($.reads.i18n.locale));
        return problem === null
          ? $.evolve({ files: next, sendError: null })
          : $.evolve({ sendError: problem });
      },
      PressedRemoveFile: ($, { index }) =>
        $.evolve({
          files: (files) => files.filter((_, at) => at !== index),
          sendError: null,
        }),
      SubmittedMessage: ($) => {
        const text = $.model.text.trim();
        const shareId = $.model.shareId;
        if (shareId === null || $.model.sending || (text === "" && $.model.files.length === 0))
          return $.model;
        return $.evolve({ sendError: null, sending: true, sentTextEdits: $.model.textEdits }).run(
          SendGuestMessage.make({ shareId, text, files: $.model.files }),
        );
      },
      // Keep anything typed or attached while the request was in flight.
      SucceededSend: ($, { sent }) =>
        $.evolve({
          sending: false,
          text: (current) => ($.model.textEdits === $.model.sentTextEdits ? "" : current),
          files: (files) => files.slice(sent),
          scrollRequest: ({ nonce }) => ({ rowId: null, nonce: nonce + 1 }),
        }),
      FailedSend: ($, { message }) => $.evolve({ sendError: message, sending: false }),
      ChangedScrollPosition: ($, { atBottom }) => $.evolve({ atBottom }),
      PressedScrollToBottom: ($) =>
        $.evolve({ scrollRequest: ({ nonce }) => ({ rowId: null, nonce: nonce + 1 }) }),
      TickedClock: ($, { nowMs }) => $.evolve({ nowMs }),
    },
    subscriptions: ({ model }) => [
      model.access === "session" &&
        model.shareId !== null &&
        !model.stream.ended &&
        Subscription.make("guest-stream", model.shareId, (shareId) =>
          Stream.unwrap(
            Effect.map(OnboardingApi.OnboardingApi, (api) =>
              api
                .guestStream(shareId)
                .pipe(
                  Stream.map((frame) =>
                    frame._tag === "rejected"
                      ? GuestMessage.RejectedStream()
                      : GuestMessage.ReceivedStreamEvent({ event: frame.event }),
                  ),
                ),
            ),
          ),
        ),
      // apps/web's ExpiryLabel: the time left moves each minute, and turns at the deadline.
      model.stream.view !== null &&
        Subscription.make("guest-clock", model.stream.view.expiresAt, (expiresAt) =>
          Stream.merge(
            Stream.fromSchedule(Schedule.spaced("1 minute")),
            Stream.fromEffect(
              Effect.flatMap(Clock.currentTimeMillis, (now) =>
                Effect.sleep(Math.max(0, Date.parse(expiresAt) - now)),
              ),
            ),
          ).pipe(
            Stream.mapEffect(() => Clock.currentTimeMillis),
            Stream.map((nowMs) => GuestMessage.TickedClock({ nowMs })),
          ),
        ),
    ],
    // apps/web titles the guest's tab with the shared thread, or the app alone in a broadcast.
    head: ({ model, props }) =>
      model.stream.view === null
        ? []
        : [Head.title(props.broadcasting === true ? APP_NAME : model.stream.view.title)],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const theme = h.props.theme ?? "dark";
      const Notice = (title: string, detail: string | null = null) =>
        h.main
          .class("m-auto flex max-w-sm flex-col gap-1 p-6 text-center")
          .children(
            h.p.class("text-sm font-medium").children(title),
            detail === null ? null : h.p.class("text-xs text-muted-foreground").children(detail),
          );
      const frame = h.div.class("flex h-dvh flex-col bg-background text-foreground");
      const invalid = () =>
        Notice(
          m(msg("This link has ended or is not valid")),
          m(msg("Ask the owner for a new link. Each link works in one browser.")),
        );

      if (model.access === "checking") return frame.children(Notice(m(msg("Connecting..."))));
      if (model.access === "none") return frame.children(invalid());
      if (model.access === "name") {
        const joining = h.isRunning(RedeemInvite);
        return frame.children(
          h.main.class("m-auto w-full max-w-xs").children(
            h.form
              .class("flex flex-col gap-3 p-6")
              .on("submit", GuestMessage.SubmittedName())
              .children(
                h.h1.class("text-base font-medium").children(m(msg("Join a shared thread"))),
                h.label
                  .attr("for", "guest-name")
                  .class("flex flex-col gap-1.5 text-sm")
                  .children(
                    m(msg("Your name")),
                    Input(h, {
                      value: model.name,
                      disabled: joining,
                      onUpdate: (value) => GuestMessage.UpdatedName({ value }),
                    })
                      .attr("id", "guest-name")
                      .attr("aria-label", m(msg("Your name")))
                      .attr("dir", "auto")
                      .attr("autocomplete", "name")
                      .attr("maxlength", String(GUEST_NAME_MAX_LENGTH)),
                  ),
                model.joinError === null
                  ? null
                  : Alert(h, { variant: "error", size: "sm" }).children(model.joinError),
                Button(h, {
                  type: "submit",
                  disabled: joining || model.name.trim() === "",
                }).children(m(msg({ context: "verb, join a shared thread" })`Join`)),
                h.p
                  .class("text-xs text-muted-foreground")
                  .children(
                    m(
                      msg(
                        "The owner sees your name and approves each message before the agent gets it.",
                      ),
                    ),
                  ),
              ),
          ),
        );
      }

      const { stream } = model;
      const view = stream.view;
      if (stream.ended || (model.rejected && view !== null)) {
        return frame.children(
          Notice(m(msg("This link has ended")), m(msg("The owner stopped sharing this thread."))),
        );
      }
      if (view === null)
        return frame.children(model.rejected ? invalid() : Notice(m(msg("Connecting..."))));
      if (stream.projection === null) return frame.children(Notice(m(msg("Connecting..."))));

      const shareId = view.shareId;
      const unplaced = unplacedGuestMessages(
        view.messages,
        stream.projection.visibleTurnItems,
        stream.awaitingRowIds,
      );
      const sending = model.sending;
      const nowMs = model.nowMs ?? appClockMs(h.reads.now);

      const Bubble = (
        key: string,
        text: string,
        files: ReadonlyArray<{ readonly id: string; readonly name: string }>,
        quiet: boolean,
      ) =>
        h.div
          .key(key)
          .class(
            "flex min-w-0 max-w-[80%] flex-col gap-2 rounded-2xl px-3 py-2 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]",
            quiet
              ? "border border-dashed border-border text-muted-foreground"
              : "bg-message text-message-foreground",
          )
          .children(
            files.length === 0
              ? null
              : h.ul.class("flex flex-wrap gap-1.5").children(
                  files.map((file) =>
                    h.li.key(file.id).children(
                      h.a
                        .attr("href", attachmentUrl(shareId, file.id))
                        .attr("target", "_blank")
                        .attr("rel", "noreferrer")
                        .class("inline-flex items-center gap-1 text-xs underline")
                        .children(
                          Icons.paperclip(h, 11),
                          h.span.attr("dir", textDirection(file.name)).children(file.name),
                        ),
                    ),
                  ),
                ),
            text === "" ? null : h.span.children(text),
          );

      return frame.children(
        h.header
          .class("flex shrink-0 items-center gap-3 border-b border-border px-4 py-2.5")
          .children(
            h.h1
              .class("min-w-0 flex-1 truncate text-sm font-medium")
              .attr("dir", textDirection(view.title))
              .children(view.title),
            h.span
              .class("shrink-0 text-xs text-muted-foreground tabular-nums")
              .children(formatGuestExpiry(view.expiresAt, nowMs, m)),
          ),
        h.main.class("flex min-h-0 flex-1 flex-col").children(
          h.div.class("relative flex min-h-0 flex-1 flex-col").children(
            h.div.class("min-h-0 flex-1 overflow-y-auto").children(
              h.div.class("mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-4").children(
                h.section.attr("aria-label", m(msg("Shared thread"))).children(
                  ThreadTimeline(h, {
                    props: {
                      rows: guestRows(stream.projection),
                      threadId: stream.projection.thread.id,
                      theme,
                      busy: false,
                      findQuery: "",
                      readOnly: true,
                      guestShareId: shareId,
                      hasEarlier: stream.historyCursor !== null,
                      loadingEarlier: h.isRunning(LoadEarlierTurns),
                      earlierError: model.historyError,
                      scrollRequest: model.scrollRequest,
                    },
                    // The guest's waiting messages follow the rows inside the list, so following
                    // the end keeps them in view.
                    slots: {
                      footer:
                        unplaced.length === 0
                          ? null
                          : h.ol
                              .attr("aria-label", m(msg("Your waiting messages")))
                              .class("flex flex-col gap-4")
                              .children(
                                unplaced.map((message) =>
                                  h.li
                                    .key(message.id)
                                    .class("flex flex-col items-end gap-1")
                                    .children(
                                      h.span
                                        .class("me-1 text-[11px] text-muted-foreground")
                                        .children(m(msg("You"))),
                                      Bubble(
                                        "bubble",
                                        message.text,
                                        message.status === "dismissed"
                                          ? []
                                          : (message.attachments ?? []).map((attachment) => ({
                                              id: attachment.id,
                                              name: attachment.name,
                                            })),
                                        message.status !== "sent",
                                      ),
                                      h.p
                                        .class("me-1 text-[10px] text-muted-foreground")
                                        .children(m(STATUS_LABEL[message.status])),
                                    ),
                                ),
                              ),
                    },
                    onEmit: (event) =>
                      event._tag === "RequestedLoadEarlier"
                        ? GuestMessage.PressedLoadEarlier()
                        : event._tag === "Scrolled"
                          ? GuestMessage.ChangedScrollPosition({ atBottom: event.atEnd })
                          : undefined,
                  }),
                ),
              ),
            ),
            !model.atBottom &&
              h.div
                .class("pointer-events-none absolute inset-x-0 bottom-3 flex justify-center")
                .children(
                  Button(h, {
                    variant: "outline",
                    size: "icon-sm",
                    shape: "round",
                    shadow: "md",
                    onPress: GuestMessage.PressedScrollToBottom(),
                  })
                    .attr("aria-label", m(msg("Scroll to end")))
                    .class("pointer-events-auto")
                    .children(Icons.chevronDown(h, 14)),
                ),
          ),
          h.div.class("mx-auto w-full max-w-3xl shrink-0 px-4 pb-4").children(
            h.form
              .class(
                "flex flex-col gap-2 rounded-3xl border border-border bg-card px-4 pt-3 pb-2.5 shadow-sm",
              )
              .on("submit", GuestMessage.SubmittedMessage())
              .children(
                model.files.length === 0
                  ? null
                  : h.ul
                      .attr("aria-label", m(msg("Attached files")))
                      .class("flex flex-wrap gap-2")
                      .children(
                        model.files.map((file, index) =>
                          h.li
                            .key(`${index}:${file.name}`)
                            .class(
                              "flex h-9 min-w-0 items-center gap-2 rounded-lg border border-border/80 bg-background/70 ps-2 pe-1 text-sm",
                            )
                            .children(
                              h.span
                                .class("max-w-40 truncate")
                                .attr("dir", textDirection(file.name))
                                .children(file.name),
                              Button(h, {
                                variant: "ghost-muted",
                                size: "icon-xs",
                                onPress: GuestMessage.PressedRemoveFile({ index }),
                              })
                                .attr("aria-label", m(msg`Remove ${{ name: file.name }}`))
                                .children(Icons.x(h, 12)),
                            ),
                        ),
                      ),
                Textarea(h, { appearance: "composer" })
                  .attr("aria-label", m(msg("Message")))
                  .attr("placeholder", m(msg("Message")))
                  .attr("rows", "2")
                  .attr("maxlength", String(GUEST_MESSAGE_MAX_LENGTH))
                  .attr("dir", markdownProseDirection(model.text))
                  .value(model.text)
                  .on("input", ({ value }) => GuestMessage.UpdatedText({ value }))
                  .on(
                    "keydown",
                    (press) =>
                      sendsGuestMessage(press) ? GuestMessage.SubmittedMessage() : undefined,
                    { preventDefault: true },
                  ),
                h.div.class("flex items-center gap-3").children(
                  h.label
                    .class(
                      "inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground",
                    )
                    .attr("title", m(msg("Attach files")))
                    .children(
                      Icons.paperclip(h, 14),
                      h.input
                        .attr("type", "file")
                        .attr("multiple", "")
                        .attr("aria-label", m(msg("Attach files")))
                        .class("sr-only")
                        .on("change", ({ files }) => GuestMessage.ChoseFiles({ files })),
                    ),
                  h.span
                    .class("min-w-0 truncate text-xs text-muted-foreground")
                    .children(view.model.shortName ?? view.model.name),
                  model.sendError === null
                    ? h.p
                        .class("min-w-0 flex-1 truncate text-xs text-muted-foreground")
                        .children(m(msg("The owner approves each message")))
                    : h.p
                        .attr("role", "alert")
                        .class("min-w-0 flex-1 text-xs text-destructive")
                        .children(model.sendError),
                  Button(h, {
                    size: "icon-sm",
                    shape: "round",
                    type: "submit",
                    disabled: sending || (model.text.trim() === "" && model.files.length === 0),
                  })
                    .attr("aria-label", m(msg("Send")))
                    .children(sending ? Spinner(h) : Icons.arrowUp(h, 14)),
                ),
              ),
          ),
        ),
      );
    },
  })
  .pipe(
    Component.provide(ReadGuestEntry.layer),
    Component.provide(RedeemInvite.layer),
    Component.provide(LoadEarlierTurns.layer),
    Component.provide(SendGuestMessage.layer),
  );
