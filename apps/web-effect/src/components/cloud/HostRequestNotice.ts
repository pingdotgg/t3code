import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Query from "effect/ui/Query";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { resolveMarkedText } from "@t3tools/client-runtime/errors";
import {
  HOST_REQUEST_MUTE_MS,
  hostRequestNotice,
  hostRequestObservedLabel,
  hostRequestPollMs,
  type HostRequestNoticeState,
} from "@t3tools/client-runtime/relay";
import { RelayHostRequest } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { AppClock, appClockMs, appVisible } from "../../lib/appClock.ts";
import { DesktopWindow } from "../../lib/desktop.ts";
import { storedJson } from "../../lib/storage.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import * as T3Connect from "../../services/T3Connect.ts";
import { Button, Dialog, Toast } from "../../ui/index.ts";
import { traceToastId } from "../clerk/accountCommands.ts";
import { HOST_REQUEST_TOAST_PREFIX, HostRequestToastInbox } from "./hostRequestToast.ts";
import * as CloudAuth from "../../services/CloudAuth.ts";
import {
  DecideHostRequest,
  HostRequestsTag,
  RelayAccountTag,
  RelayQueryError,
  relayQueryError,
} from "./t3ConnectCommands.ts";

// apps/web's DesktopHostRequestNotice (HostRequests.tsx): on the desktop, a toast for a machine
// asking to join the signed-in T3 Connect account, a dialog to review it, and a day's quiet after
// it is dismissed or rejected.

/** apps/web's per-account mute, in its key and format. */
const mutedUntilStore = (accountId: string) =>
  storedJson(`t3code:host-request-mute-until:${accountId}`, Schema.Finite);

/** apps/web's hostRequestListAtom, polled as often as client-runtime's hostRequestPollMs says. */
export class PollHostRequests extends Query.Service<PollHostRequests>()(
  "t3-connect/PollHostRequests",
  {
    args: { accountId: Schema.String, pollMs: Schema.Number },
    success: Schema.Array(RelayHostRequest),
    error: RelayQueryError,
    staleTime: "5 seconds",
    refetchInterval: (_result, args) => `${args.pollMs} millis`,
    tags: [RelayAccountTag, HostRequestsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      return () => connect.hostRequests.pipe(Effect.mapError(relayQueryError));
    }),
  );
}

const Decision = Schema.Literals(["approve", "reject"]);

export const HostRequestNoticeMessage = UiSchema.TaggedEnum({
  ReceivedAccount: { accountId: Schema.NullOr(Schema.String), mutedUntil: Schema.Number },
  ReceivedEnabled: { enabled: Schema.Boolean },
  ChangedVisible: { visible: Schema.Boolean },
  /** The relay's latest list, kept while a read with a new poll interval runs. */
  ReceivedRequests: { requests: Schema.Array(RelayHostRequest) },
  PressedReview: {},
  DismissedToast: {},
  PressedNotNow: {},
  ClosedDialog: {},
  PressedDecide: { request: RelayHostRequest, decision: Decision },
  CompletedDecide: {
    request: RelayHostRequest,
    decision: Decision,
    error: Schema.NullOr(RelayQueryError),
  },
});
type Msg = typeof HostRequestNoticeMessage.Type;

const Model = Schema.Struct({
  accountId: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  visible: Schema.Boolean,
  mutedUntil: Schema.Number,
  review: Schema.NullOr(RelayHostRequest),
  approval: Schema.NullOr(Schema.Struct({ requestId: Schema.String, at: Schema.Number })),
  busy: Schema.Boolean,
  requests: Schema.Array(RelayHostRequest),
  /** The request whose toast shows. */
  toastId: Schema.NullOr(Schema.String),
});
type Model = typeof Model.Type;

const noticeOf = (model: Model, now: number) => {
  const state: HostRequestNoticeState = {
    mutedUntil: model.mutedUntil,
    review: model.review,
    approval: model.approval,
  };
  return { state, notice: hostRequestNotice(state, model.requests, now) };
};

type ToastRequest = ReturnType<typeof Toast.add> | ReturnType<typeof Toast.close>;

interface Reads {
  readonly now: string;
  readonly i18n: { readonly locale: string };
}

/**
 * `next`, with the toast requests that keep one toast for the request to notice, until it is
 * reviewed, dismissed or withdrawn.
 */
function settled(next: Model, reads: Reads) {
  const m = messagesFor(reads.i18n.locale);
  const { notice } = noticeOf(next, appClockMs(reads.now));
  const wanted = next.enabled && notice?.kind === "toast" ? notice.request : null;
  const toasts: Array<ToastRequest> = [];
  if (next.toastId !== null && next.toastId !== wanted?.requestId) {
    toasts.push(Toast.close(`${HOST_REQUEST_TOAST_PREFIX}${next.toastId}`));
  }
  if (wanted !== null && wanted.requestId !== next.toastId) {
    toasts.push(
      Toast.add({
        id: `${HOST_REQUEST_TOAST_PREFIX}${wanted.requestId}`,
        variant: "info",
        title: m(msg("Add machine to T3 Connect?")),
        description: `${m(msg("Reported name"))} · ${wanted.reported.hostName}`,
        timeout: 0,
      }),
    );
  }
  return { model: { ...next, toastId: wanted?.requestId ?? null }, toasts };
}

/**
 * apps/web's mute: no toast for a day, and the review closes unless another request's is open
 * while `rejectedId` is rejected.
 */
function muted(model: Model, reads: Reads, rejectedId?: string): Model {
  return {
    ...model,
    mutedUntil: appClockMs(reads.now) + HOST_REQUEST_MUTE_MS,
    review:
      rejectedId !== undefined && model.review?.requestId !== rejectedId ? model.review : null,
  };
}

/** Saves the mute under the account, in apps/web's key. */
const saveMute = (model: Model) =>
  model.accountId === null ? [] : [mutedUntilStore(model.accountId).save(model.mutedUntil)];

const Details = (h: Html.H<Msg>, request: RelayHostRequest, m: M) => {
  const observed = hostRequestObservedLabel(request);
  const { platform, arch, version } = request.reported;
  return [
    h.p
      .key("reported")
      .children(m(msg`Reported: ${{ platform }} ${{ arch }}, T3 Code ${{ version }}`)),
    observed === null ? null : h.p.key("observed").children(m(msg`Seen from ${{ observed }}`)),
  ];
};

export const HostRequestNotice = Html.component({
  name: "HostRequestNotice",
  model: Model,
  message: HostRequestNoticeMessage,
  reads: { i18n: I18n, now: AppClock, desktop: DesktopWindow },
  queries: {
    requests: {
      query: PollHostRequests,
      args: ({ model, reads }) => {
        if (!reads.desktop || !model.enabled || !model.visible || model.accountId === null) {
          return undefined;
        }
        return {
          accountId: model.accountId,
          pollMs: hostRequestPollMs(
            { mutedUntil: model.mutedUntil, review: model.review, approval: model.approval },
            model.review === null ? null : { kind: "review", request: model.review, code: null },
            appClockMs(reads.now),
          ),
        };
      },
      onChange: (result) =>
        AsyncResult.isSuccess(result)
          ? HostRequestNoticeMessage.ReceivedRequests({ requests: result.value })
          : undefined,
    },
  },
  restore: false,
})
  .make({
    init: () => ({
      accountId: null,
      enabled: false,
      visible: true,
      mutedUntil: 0,
      review: null,
      approval: null,
      busy: false,
      requests: [],
      toastId: null,
    }),
    subscriptions: () => [
      Subscription.make(
        "host-request-account",
        Stream.unwrap(
          Effect.map(Effect.service(CloudAuth.CloudAuth), (auth) =>
            auth.state.pipe(
              Stream.map((state) => state.account?.accountId ?? null),
              Stream.changes,
            ),
          ),
        ).pipe(
          Stream.mapEffect((accountId) =>
            Effect.map(
              accountId === null ? Effect.succeedNone : mutedUntilStore(accountId).get,
              (stored) =>
                HostRequestNoticeMessage.ReceivedAccount({
                  accountId,
                  mutedUntil: Option.getOrElse(stored, () => 0),
                }),
            ),
          ),
        ),
      ),
      Subscription.make(
        "host-request-setting",
        Stream.unwrap(
          Effect.map(SettingsCoreApi.SettingsCoreApi, (api) =>
            api.clientSettings.pipe(
              Stream.map((settings) => settings.hostRequestNotificationsEnabled),
              Stream.changes,
              Stream.map((enabled) => HostRequestNoticeMessage.ReceivedEnabled({ enabled })),
            ),
          ),
        ),
      ),
      Subscription.make(
        "host-request-visible",
        appVisible.pipe(
          Stream.map((visible) => HostRequestNoticeMessage.ChangedVisible({ visible })),
        ),
      ),
      Subscription.make(
        "host-request-toast",
        Stream.unwrap(
          Effect.map(HostRequestToastInbox, (inbox) =>
            inbox.receive.pipe(
              Stream.map((choice) =>
                choice === "review"
                  ? HostRequestNoticeMessage.PressedReview()
                  : HostRequestNoticeMessage.DismissedToast(),
              ),
            ),
          ),
        ),
      ),
    ],
    update: ($, message) => {
      const reads = $.reads;
      let next: Model = $.model;
      switch (message._tag) {
        case "ReceivedAccount":
          if (message.accountId === $.model.accountId) return $.model;
          next = {
            ...$.model,
            accountId: message.accountId,
            mutedUntil: message.mutedUntil,
            review: null,
            approval: null,
            requests: [],
          };
          break;
        case "ReceivedEnabled":
          next = { ...$.model, enabled: message.enabled };
          break;
        case "ChangedVisible":
          next = { ...$.model, visible: message.visible };
          break;
        case "ReceivedRequests":
          next = { ...$.model, requests: message.requests };
          break;
        case "PressedReview": {
          const { notice } = noticeOf($.model, appClockMs(reads.now));
          if (notice?.kind !== "toast") return $.model;
          next = { ...$.model, review: notice.request };
          break;
        }
        // The user closed the toast; one closed because its request went away says nothing.
        case "DismissedToast":
          if ($.model.toastId === null) return $.model;
          next = muted({ ...$.model, toastId: null }, reads);
          break;
        case "PressedNotNow":
        case "ClosedDialog":
          if ($.model.busy) return $.model;
          next = muted($.model, reads);
          break;
        case "PressedDecide": {
          const { request, decision } = message;
          if ($.model.busy || $.model.accountId === null) return $.model;
          return $.evolve({ busy: true }).run(
            DecideHostRequest.make({ request, decision }).pipe(
              Command.match({
                onSuccess: () =>
                  HostRequestNoticeMessage.CompletedDecide({ request, decision, error: null }),
                onFailure: (error: RelayQueryError) =>
                  HostRequestNoticeMessage.CompletedDecide({ request, decision, error }),
              }),
            ),
          );
        }
        case "CompletedDecide": {
          const { request, decision, error } = message;
          next = { ...$.model, busy: false };
          if (error !== null) {
            const m = messagesFor(reads.i18n.locale);
            const reason = resolveMarkedText(error.text, m);
            return $.evolve(next).send(
              Toast.Owner,
              Toast.add({
                id: traceToastId("host-request-failed", error.traceId),
                variant: "error",
                title:
                  decision === "approve"
                    ? m(msg("Could not add machine"))
                    : m(msg("Could not reject machine")),
                description: reason.trim() === "" ? m(msg("Try again in a moment.")) : reason,
              }),
            );
          }
          next =
            decision === "reject"
              ? muted(next, reads, request.requestId)
              : {
                  ...next,
                  approval: { requestId: request.requestId, at: appClockMs(reads.now) },
                  review: next.review?.requestId === request.requestId ? null : next.review,
                };
          break;
        }
      }
      const result = settled(next, reads);
      const persist = result.model.mutedUntil === $.model.mutedUntil ? [] : saveMute(result.model);
      const [head, ...rest] = result.toasts;
      if (head === undefined) return $.evolve(result.model).run(...persist);
      let step = $.evolve(result.model).send(Toast.Owner, head);
      for (const toast of rest) step = step.send(Toast.Owner, toast);
      return step.run(...persist);
    },
    view: (h, model) => {
      const notice = noticeOf(model, appClockMs(h.reads.now)).notice;
      if (!h.reads.desktop || !model.enabled || notice?.kind !== "review") {
        return h.span.class("hidden");
      }
      const m = messagesFor(h.reads.i18n.locale);
      const { request, code } = notice;
      return Dialog.AlertRoot(h, {
        key: "host-request-review",
        props: { open: true },
        onEmit: Dialog.events(h, { onClose: () => HostRequestNoticeMessage.ClosedDialog() }),
        view: (dialog) =>
          Dialog.AlertContent(h, dialog, {
            children: [
              Dialog.Header(h).children(
                Dialog.Title(h, dialog).children(m(msg("Add machine to T3 Connect?"))),
                Dialog.Description(h, dialog).children(
                  code === null
                    ? m(msg("This request's key does not match. Reject it."))
                    : m(msg("Add it only if the machine shows this code.")),
                ),
                h.div
                  .class("text-sm text-muted-foreground")
                  .children(
                    code === null
                      ? null
                      : h.p
                          .class("font-mono text-2xl font-semibold tracking-wider text-foreground")
                          .attr("dir", "ltr")
                          .children(code),
                    h.p
                      .class("mt-4")
                      .children(
                        `${m(msg("Reported name"))} · `,
                        h.bdi.children(request.reported.hostName),
                      ),
                    ...Details(h, request, m),
                  ),
              ),
              Dialog.Footer(h).children(
                Button(h, {
                  variant: "ghost",
                  disabled: model.busy,
                  onPress: HostRequestNoticeMessage.PressedNotNow(),
                }).children(m(msg("Not now"))),
                Button(h, {
                  variant: "outline",
                  disabled: model.busy,
                  onPress: HostRequestNoticeMessage.PressedDecide({ request, decision: "reject" }),
                }).children(m(msg("Reject"))),
                code === null
                  ? null
                  : Button(h, {
                      disabled: model.busy,
                      onPress: HostRequestNoticeMessage.PressedDecide({
                        request,
                        decision: "approve",
                      }),
                    }).children(m(msg("Add machine"))),
              ),
            ],
          }),
      });
    },
  })
  .pipe(Component.provide([PollHostRequests.layer, DecideHostRequest.layer]));
