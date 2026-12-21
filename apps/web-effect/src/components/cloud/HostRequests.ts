import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { resolveMarkedText } from "@t3tools/client-runtime/errors";
import { hostRequestObservedLabel, verifiedHostRequestCode } from "@t3tools/client-runtime/relay";
import { RelayHostRequest } from "@t3tools/contracts/relay";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { MonitorSmartphone } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";

import { Button, LucideIcon, Toast } from "../../ui/index.ts";
import { ProfileRow } from "../clerk/profilePage.ts";
import { traceToastId } from "../clerk/accountCommands.ts";
import {
  DecideHostRequest,
  GetRelayHostRequests,
  RefreshHostRequests,
  RelayQueryError,
} from "./t3ConnectCommands.ts";

// Port of apps/web/src/components/cloud/HostRequests.tsx.

const Decision = Schema.Literals(["approve", "reject"]);

export const HostRequestsMessage = UiSchema.TaggedEnum({
  PressedDecide: { request: RelayHostRequest, decision: Decision },
  CompletedDecide: { decision: Decision, error: Schema.NullOr(RelayQueryError) },
  PressedRetry: {},
  TickedMinute: { nowMs: Schema.Number },
});
type Msg = typeof HostRequestsMessage.Type;
type H = Html.H<Msg>;

const Model = Schema.Struct({
  pendingId: Schema.NullOr(Schema.String),
  nowMs: Schema.Number,
});
type Model = typeof Model.Type;

const RequestRow = (h: H, request: RelayHostRequest, model: Model, m: M) => {
  const code = verifiedHostRequestCode(request);
  const observed = hostRequestObservedLabel(request);
  const { hostName, platform, arch, version } = request.reported;
  const busy = model.pendingId !== null;
  return ProfileRow(
    h,
    request.requestId,
    LucideIcon(h, MonitorSmartphone, { size: 16 }),
    h.div.children(
      h.div.class("flex items-start gap-4").children(
        h.div
          .class("min-w-0 flex-1 text-xs leading-4.5 text-muted-foreground")
          .children(
            h.h4.class("truncate text-sm font-medium text-foreground").children(hostName),
            h.p
              .class("mt-1")
              .children(m(msg`Reported: ${{ platform }} ${{ arch }}, T3 Code ${{ version }}`)),
            observed === null ? null : h.p.children(m(msg`Seen from ${{ observed }}`)),
            h.p.children(
              m(
                msg`Requested ${{ time: formatRelativeTimeLabel(request.createdAt, m, model.nowMs) }}`,
              ),
            ),
          ),
        h.div.class("flex shrink-0 gap-2").children(
          Button(h, {
            size: "sm",
            variant: "ghost",
            disabled: busy,
            onPress: HostRequestsMessage.PressedDecide({ request, decision: "reject" }),
          }).children(m(msg("Reject"))),
          request.status === "pending" && code !== null
            ? Button(h, {
                size: "sm",
                disabled: busy,
                onPress: HostRequestsMessage.PressedDecide({ request, decision: "approve" }),
              }).children(m(msg("Add machine")))
            : null,
        ),
      ),
      code === null
        ? h.p
            .class("mt-2 text-xs text-destructive-foreground")
            .attr("role", "alert")
            .children(m(msg("This request's key does not match. Reject it.")))
        : [
            h.p.key("code").class("mt-2 font-mono text-sm text-foreground").children(code),
            h.p
              .key("status")
              .class("text-xs text-muted-foreground")
              .attr("role", "status")
              .children(
                request.status === "pending"
                  ? m(msg("Add it only if the machine shows this code."))
                  : m(msg("Waiting for the machine to connect")),
              ),
          ],
    ),
  );
};

/** Machines asking to join this account through `t3 connect --for`. Hidden when there are none. */
export const HostRequests = Html.component({
  name: "HostRequests",
  props: Schema.Struct({ accountId: Schema.NullOr(Schema.String) }),
  model: Model,
  message: HostRequestsMessage,
  reads: { i18n: I18n },
  queries: {
    requests: {
      query: GetRelayHostRequests,
      args: ({ props }) => (props.accountId === null ? undefined : { accountId: props.accountId }),
    },
  },
  restore: (model) => ({ ...model, pendingId: null }),
})
  .make({
    init: () => ({ pendingId: null, nowMs: Date.now() }),
    subscriptions: () => [
      Subscription.make(
        "host-requests-clock",
        Stream.tick("1 minute").pipe(
          Stream.map(() => HostRequestsMessage.TickedMinute({ nowMs: Date.now() })),
        ),
      ),
    ],
    update: {
      PressedDecide: ($, { request, decision }) =>
        $.props.accountId === null || $.model.pendingId !== null
          ? $.model
          : $.evolve({ pendingId: request.requestId }).run(
              DecideHostRequest.make({ request, decision }).pipe(
                Command.match({
                  onSuccess: () => HostRequestsMessage.CompletedDecide({ decision, error: null }),
                  onFailure: (error: RelayQueryError) =>
                    HostRequestsMessage.CompletedDecide({ decision, error }),
                }),
              ),
            ),
      CompletedDecide: ($, { decision, error }) => {
        const settled = $.evolve({ pendingId: null });
        if (error === null) return settled;
        const m = messagesFor($.reads.i18n.locale);
        const reason = resolveMarkedText(error.text, m);
        return settled.send(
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
      },
      PressedRetry: ($) => $.run(RefreshHostRequests.make({})),
      TickedMinute: ($, { nowMs }) => $.evolve({ nowMs }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const result = h.queries.requests;
      const list = AsyncResult.isSuccess(result) ? result.value : [];
      const failure = Option.getOrNull(AsyncResult.error(result));
      if (list.length === 0 && failure === null) return h.div.class("contents");
      return h.section
        .class("border-t py-4")
        .attr("aria-labelledby", "t3-connect-host-requests")
        .children(
          h.h3
            .attr("id", "t3-connect-host-requests")
            .class("text-sm font-medium text-foreground")
            .children(m(msg("Machines waiting to join"))),
          failure === null
            ? null
            : h.div
                .class("mt-2 flex items-start justify-between gap-4 text-xs")
                .attr("role", "alert")
                .children(
                  h.p
                    .class("min-w-0 text-destructive-foreground")
                    .children(resolveMarkedText(failure.text, m)),
                  Button(h, {
                    size: "sm",
                    variant: "outline",
                    onPress: HostRequestsMessage.PressedRetry(),
                  }).children(m(msg("Retry"))),
                ),
          h.ul.class("mt-2").children(list.map((request) => RequestRow(h, request, model, m))),
        );
    },
  })
  .pipe(
    Component.provide([
      GetRelayHostRequests.layer,
      DecideHostRequest.layer,
      RefreshHostRequests.layer,
    ]),
  );
