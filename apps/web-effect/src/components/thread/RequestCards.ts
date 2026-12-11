import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { feedbackRequestFailureMessage } from "@t3tools/client-runtime/feedback-request";
import {
  linkRequestAnswerInput,
  linkRequestDisplay,
  linkRequestFailureMessage,
  linkRequestTargetName,
  type LinkRequestItem,
} from "@t3tools/client-runtime/link-request";
import { secretRequestFailureMessage } from "@t3tools/client-runtime/secret-request";
import {
  ThreadId,
  TurnItemId,
  type AuthMcpClientAccess,
  type SecretRequestAnswerInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { asText, messagesFor } from "../../i18n/messages.ts";
import type { M as Messages } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";

import * as ThreadApi from "../../services/ThreadApi.ts";
import { Check, ChevronDown, Link as LinkIcon, Lock, MessageSquare, Minus } from "lucide";

import {
  Alert,
  Button,
  Card,
  Collapsible,
  Input,
  LucideIcon,
  type LucideIconNode,
  NativeSelect,
  Switch,
} from "../../ui/index.ts";
import { ThreadIcons } from "./threadIcons.ts";
import { ThreadRow } from "../../domain/thread/timeline.ts";

const answerCases = {
  SucceededAnswer: {},
  FailedAnswer: { message: Schema.String },
} as const;

const Secret = Schema.Redacted(Schema.String);
/** Field name → typed value. The empty key is a request's single unnamed value. */
const SecretValues = Schema.Record(Schema.String, Secret);
const emptySecret = Redacted.make("");

const SecretCardMessage = UiSchema.TaggedEnum({
  UpdatedValue: { key: Schema.String, value: Secret },
  ToggledReveal: {},
  PressedSave: {},
  PressedDecline: {},
  ...answerCases,
});

const FeedbackCardMessage = UiSchema.TaggedEnum({
  ToggledConversation: { checked: Schema.Boolean },
  ToggledReport: { open: Schema.Boolean },
  PressedAnswer: { answer: Schema.Literals(["send", "decline"]) },
  ...answerCases,
});

const LinkCardMessage = UiSchema.TaggedEnum({
  UpdatedAddress: { value: Schema.String },
  UpdatedPairingCode: { value: Schema.String },
  SelectedAccess: { value: Schema.String },
  PressedLink: {},
  PressedDecline: {},
  ...answerCases,
});

/** Saves `values`, or declines with null. The values stay `Redacted` until the request is built. */
class AnswerSecret extends Command.Service<AnswerSecret>()("t3/thread/AnswerSecret", {
  args: { threadId: ThreadId, turnItemId: TurnItemId, values: Schema.NullOr(SecretValues) },
  success: SecretCardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ threadId, turnItemId, values }) =>
        api.answerSecret({ threadId, turnItemId, answer: secretAnswer(values) }).pipe(
          Effect.match({
            onSuccess: () => SecretCardMessage.SucceededAnswer(),
            onFailure: (error) =>
              SecretCardMessage.FailedAnswer({
                message:
                  error._tag === "RequestAnswerError"
                    ? secretRequestFailureMessage(error.cause)
                    : error.message,
              }),
          }),
        );
    }),
  );
}

function secretAnswer(values: typeof SecretValues.Type | null): SecretRequestAnswerInput["answer"] {
  if (values === null) return { type: "decline" };
  const entries = Object.entries(values).map(
    ([key, value]) => [key, Redacted.value(value)] as const,
  );
  const single = entries.length === 1 ? entries[0] : undefined;
  return single !== undefined && single[0] === ""
    ? { type: "save", secret: single[1] }
    : { type: "save", values: Object.fromEntries(entries) };
}

class AnswerFeedback extends Command.Service<AnswerFeedback>()("t3/thread/AnswerFeedback", {
  args: {
    threadId: ThreadId,
    itemId: TurnItemId,
    answer: Schema.Literals(["send", "decline"]),
    includeConversation: Schema.Boolean,
  },
  success: FeedbackCardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ threadId, itemId, answer, includeConversation }) =>
        api
          .answerFeedback({
            threadId: threadId,
            turnItemId: itemId,
            answer,
            ...(answer === "send" ? { includeConversation } : {}),
          })
          .pipe(
            Effect.match({
              onSuccess: () => FeedbackCardMessage.SucceededAnswer(),
              onFailure: (error) =>
                FeedbackCardMessage.FailedAnswer({
                  message:
                    error._tag === "RequestAnswerError"
                      ? feedbackRequestFailureMessage(error.cause)
                      : error.message,
                }),
            }),
          );
    }),
  );
}

class AnswerLink extends Command.Service<AnswerLink>()("t3/thread/AnswerLink", {
  args: {
    threadId: ThreadId,
    itemId: TurnItemId,
    decline: Schema.Boolean,
    url: Schema.String,
    access: Schema.String,
    pairingCode: Schema.String,
  },
  success: LinkCardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ threadId, itemId, decline, url, access, pairingCode }) => {
        const item = { id: itemId, threadId: threadId };
        const input = decline
          ? linkRequestAnswerInput(item, { type: "decline" })
          : linkRequestAnswerInput(item, {
              type: "link",
              target: { url },
              access: access as AuthMcpClientAccess,
              pairingCode,
            });
        return input === null
          ? Effect.succeed(
              LinkCardMessage.FailedAnswer({ message: msg("Enter the address and pairing code.") }),
            )
          : api.answerLink(input).pipe(
              Effect.match({
                onSuccess: () => LinkCardMessage.SucceededAnswer(),
                onFailure: (error) =>
                  LinkCardMessage.FailedAnswer({
                    message:
                      error._tag === "RequestAnswerError"
                        ? linkRequestFailureMessage(error.cause)
                        : error.message,
                  }),
              }),
            );
      };
    }),
  );
}

/** apps/web's settled request: one work-log line, "title · status". */
function answered<M>(
  h: Html.H<M>,
  m: Messages,
  title: string,
  statusLabel: string,
  icon: LucideIconNode = Check,
) {
  return h.div
    .attr("data-timeline-row", "request")
    .class("group/timeline-row relative w-full min-w-0 rounded-md px-0.5 py-0.5 text-left")
    .children(
      h.div
        .class("flex min-h-6 min-w-0 select-none items-center gap-1.5 text-sm leading-relaxed")
        .children(
          h.span
            .class("flex size-6 shrink-0 items-center justify-center text-icon-muted")
            .children(LucideIcon(h, icon, { size: 14 })),
          h.div
            .class("min-w-0 flex-1 truncate text-secondary-label")
            .children(statusLabel ? `${title} · ${m(statusLabel)}` : title),
        ),
    );
}

const FEEDBACK_ICONS = { pending: Lock, elsewhere: Lock, sent: Check, "not-sent": Minus };

/** apps/web's settled feedback report: a work-log row that opens the report it drafted. */
function answeredFeedback(
  h: Html.H<typeof FeedbackCardMessage.Type>,
  m: Messages,
  row: Pick<
    typeof ThreadRow.cases.FeedbackRequest.Type,
    "id" | "outcome" | "statusLabel" | "fields" | "traceSummary"
  >,
  open: boolean,
) {
  return Collapsible.Root(h, {
    key: `feedback:${row.id}`,
    props: { open },
    onEmit: Collapsible.events(h, {
      onToggle: (next) => FeedbackCardMessage.ToggledReport({ open: next }),
    }),
    view: (report) =>
      report
        .root(
          h.div.attr("data-timeline-row", "request").attr("data-v2-item-type", "feedback_request"),
        )
        .children(
          report
            .trigger(
              h.button.class(
                "group/timeline-row relative flex min-h-6 w-full min-w-0 cursor-pointer select-none items-center gap-1.5 rounded-md px-0.5 py-0.5 text-left text-sm leading-relaxed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
              ),
            )
            .children(
              h.span
                .class("flex size-6 shrink-0 items-center justify-center text-icon-muted")
                .children(LucideIcon(h, FEEDBACK_ICONS[row.outcome], { size: 14 })),
              h.span
                .class("min-w-0 flex-1 truncate text-secondary-label")
                .children(`${m(msg("Feedback for the T3 team"))} · ${m(row.statusLabel)}`),
              h.span
                .attr("aria-hidden", "true")
                .class("flex shrink-0 text-icon-muted")
                .children(LucideIcon(h, ChevronDown, { size: 14 })),
            ),
          report
            .panel(h.div.class("flex min-w-0 flex-col gap-2 pt-2 pb-1 pl-5"))
            ?.children(
              h.dl
                .class("grid min-w-0 grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm")
                .children(
                  row.fields.flatMap((field) => [
                    h.dt
                      .key(`${field.label}:t`)
                      .class("text-muted-foreground")
                      .children(m(field.label)),
                    h.dd
                      .key(`${field.label}:d`)
                      .class("min-w-0 wrap-anywhere text-foreground")
                      .children(m(field.value)),
                  ]),
                ),
              row.traceSummary.length > 0 &&
                h.p.class("text-xs text-muted-foreground").children(m(row.traceSummary)),
            ) ?? null,
        ),
  });
}

/**
 * An agent's request for a secret. The value goes to the server's secret store, never the chat.
 * The values are `Redacted`, so the Router never writes this card's state into history.
 */
export const SecretRequestCard = Html.component({
  name: "SecretRequestCard",
  props: ThreadRow.cases.SecretRequest,
  model: Schema.Struct({
    values: SecretValues,
    reveal: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  message: SecretCardMessage,
  reads: { i18n: I18n },
})
  .make({
    init: () => ({ values: {}, reveal: false, error: null }),
    update: {
      UpdatedValue: ($, { key, value }) => $.evolve({ values: (v) => ({ ...v, [key]: value }) }),
      ToggledReveal: ($) => $.evolve({ reveal: (r) => !r }),
      PressedSave: ($) => {
        const entries = $.props.inputs.map(
          (input) =>
            [
              input.key,
              Redacted.make(Redacted.value($.model.values[input.key] ?? emptySecret).trim()),
            ] as const,
        );
        if (entries.some(([, value]) => Redacted.value(value).length === 0)) {
          return $.evolve({ error: msg("Fill in every field first.") });
        }
        return $.evolve({ error: null }).run(
          AnswerSecret.make({
            threadId: $.props.threadId,
            turnItemId: $.props.id,
            values: Object.fromEntries(entries),
          }),
        );
      },
      PressedDecline: ($) =>
        $.evolve({ error: null }).run(
          AnswerSecret.make({ threadId: $.props.threadId, turnItemId: $.props.id, values: null }),
        ),
      SucceededAnswer: ($) => $.evolve({ values: {} }),
      FailedAnswer: ($, { message }) => $.evolve({ error: message }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const row = h.props;
      if (!row.pending) return answered(h, m, row.label, row.statusLabel || msg("Answered"));
      const busy = h.isRunning(AnswerSecret);
      return Card.Root(h)
        .attr("aria-label", m(msg`Secret request: ${{ label: row.label }}`))
        .class("gap-3 p-4 text-xs")
        .children(
          h.div
            .class("flex items-center gap-2 text-sm font-medium text-foreground")
            .children(
              h.span.class("text-muted-foreground").children(ThreadIcons.key(h, 13)),
              h.span.children(row.label),
            ),
          row.reason.trim().length > 0 &&
            h.p
              .class("wrap-anywhere whitespace-pre-line text-muted-foreground")
              .children(row.reason),
          row.link !== null &&
            h.a
              .attr("href", row.link.href)
              .attr("target", "_blank")
              .attr("rel", "noopener noreferrer")
              .class(
                "inline-flex w-fit items-center gap-1 text-foreground underline-offset-4 hover:underline",
              )
              .children(ThreadIcons.externalLink(h, 11), m(msg`Open ${{ host: row.link.host }}`)),
          h.div.class("flex flex-col gap-2").children(
            row.inputs.map((input) =>
              h.label
                .key(input.key || "value")
                .class("flex flex-col gap-1")
                .children(
                  row.inputs.length > 1 &&
                    h.span.class("text-muted-foreground").children(input.label),
                  Input(h, {
                    value: Redacted.value(model.values[input.key] ?? emptySecret),
                    size: "sm",
                    onUpdate: (value) =>
                      SecretCardMessage.UpdatedValue({
                        key: input.key,
                        value: Redacted.make(value),
                      }),
                  })
                    .attr("type", input.secret && !model.reveal ? "password" : "text")
                    // Edge adds its own reveal button to password inputs; this card has its own.
                    .class("[&::-ms-reveal]:hidden")
                    .attr("autocomplete", "off")
                    .attr("placeholder", m(input.placeholder))
                    .attr("aria-label", input.label),
                ),
            ),
          ),
          h.p.class("text-muted-foreground").children(m(row.privacyNote)),
          model.error !== null &&
            Alert(h, { variant: "error", size: "sm" }).children(m(model.error)),
          h.div.class("flex items-center justify-between gap-2").children(
            row.inputs.some((input) => input.secret) &&
              Button(h, {
                variant: "ghost-muted",
                size: "xs",
                onPress: SecretCardMessage.ToggledReveal(),
              }).children(model.reveal ? m(msg("Hide")) : m(msg("Show"))),
            h.div.class("ml-auto flex gap-1.5").children(
              Button(h, {
                variant: "ghost-muted",
                size: "xs",
                disabled: busy,
                onPress: SecretCardMessage.PressedDecline(),
              }).children(m(msg("Decline"))),
              Button(h, {
                variant: "default",
                size: "xs",
                disabled: busy,
                onPress: SecretCardMessage.PressedSave(),
              }).children(m(msg("Save securely"))),
            ),
          ),
        );
    },
  })
  .pipe(Component.provide(AnswerSecret.layer));

/** A report the agent drafted for T3 Code's maintainers; nothing is sent until the user says so. */
export const FeedbackRequestCard = Html.component({
  name: "FeedbackRequestCard",
  /** `canAnswer`: false for a viewer who can see the report but not send or decline it. */
  props: Schema.Struct({ ...ThreadRow.cases.FeedbackRequest.fields, canAnswer: Schema.Boolean }),
  model: Schema.Struct({
    includeConversation: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
    /** A settled report's preview is open. */
    open: Schema.Boolean,
  }),
  message: FeedbackCardMessage,
  reads: { i18n: I18n },
})
  .make({
    init: () => ({ includeConversation: false, error: null, open: false }),
    update: {
      ToggledConversation: ($, { checked }) => $.evolve({ includeConversation: checked }),
      ToggledReport: ($, { open }) => $.evolve({ open }),
      PressedAnswer: ($, { answer }) =>
        $.evolve({ error: null }).run(
          AnswerFeedback.make({
            threadId: $.props.threadId,
            itemId: $.props.id,
            answer,
            includeConversation: $.model.includeConversation,
          }),
        ),
      SucceededAnswer: ($) => $,
      FailedAnswer: ($, { message }) => $.evolve({ error: message }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const row = h.props;
      if (!row.pending) return answeredFeedback(h, m, row, model.open);
      const disabled = h.isRunning(AnswerFeedback) || !row.canAnswer;
      // apps/web PendingFeedbackRequest.
      return Card.Root(h)
        .attr("aria-label", m(msg("Feedback for the T3 team")))
        .attr("data-v2-item-type", "feedback_request")
        .class("min-w-0 gap-3 p-4")
        .children(
          h.div
            .class("flex min-w-0 flex-col gap-1")
            .children(
              h.h3
                .class("flex items-center gap-1.5 text-sm font-medium text-foreground")
                .children(
                  h.span
                    .class("flex shrink-0 text-icon-muted")
                    .children(LucideIcon(h, MessageSquare, { size: 14 })),
                  m(msg("Send this report to the T3 team?")),
                ),
              h.p
                .class("text-xs text-muted-foreground")
                .children(
                  m(
                    msg(
                      "This is everything that leaves your machine. Nothing is sent unless you press Send.",
                    ),
                  ),
                ),
            ),
          row.conversationHint !== null &&
            h.label.class("flex min-w-0 items-center justify-between gap-3").children(
              h.span
                .class("flex min-w-0 flex-col")
                .children(
                  h.span
                    .class("text-sm text-foreground")
                    .children(m(msg("Include the conversation"))),
                  h.span.class("text-xs text-muted-foreground").children(m(row.conversationHint)),
                ),
              Switch(h, {
                checked: model.includeConversation,
                size: "sm",
                disabled,
                label: m(msg("Include the conversation")),
                onCheckedChange: (checked) => FeedbackCardMessage.ToggledConversation({ checked }),
              }),
            ),
          h.div
            .class("flex min-w-0 flex-col gap-2")
            .children(
              h.dl
                .class("grid min-w-0 grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm")
                .children(
                  row.fields.flatMap((field) => [
                    h.dt
                      .key(`${field.label}:t`)
                      .class("text-muted-foreground")
                      .children(m(field.label)),
                    h.dd
                      .key(`${field.label}:d`)
                      .class("min-w-0 wrap-anywhere text-foreground")
                      .children(m(field.value)),
                  ]),
                ),
              row.traceSummary.length > 0 &&
                h.p.class("text-xs text-muted-foreground").children(m(row.traceSummary)),
            ),
          model.error !== null
            ? h.p.attr("role", "alert").class("text-xs text-destructive").children(m(model.error))
            : !row.canAnswer &&
                h.p
                  .class("text-xs text-muted-foreground")
                  .children(
                    m(
                      msg(
                        "Only someone who can run agents on this machine can send or decline it.",
                      ),
                    ),
                  ),
          h.div.class("flex items-center justify-end gap-2").children(
            Button(h, {
              variant: "ghost-muted",
              size: "sm",
              disabled,
              onPress: FeedbackCardMessage.PressedAnswer({ answer: "decline" }),
            }).children(m(msg("Don't send"))),
            Button(h, {
              size: "sm",
              disabled,
              onPress: FeedbackCardMessage.PressedAnswer({ answer: "send" }),
            }).children(m(msg("Send"))),
          ),
        );
    },
  })
  .pipe(Component.provide(AnswerFeedback.layer));

const ACCESS_OPTIONS: ReadonlyArray<{
  readonly value: AuthMcpClientAccess;
  readonly label: string;
}> = [
  { value: "read-only", label: msg("Read only") },
  {
    value: "approval-required",
    label: asText(msg({ context: "permission mode, agent asks before acting" })`Supervised`),
  },
  { value: "auto-accept-edits", label: msg("Auto-accept edits") },
  {
    value: "auto",
    label: asText(msg({ context: "permission mode, provider approves routine actions" })`Auto`),
  },
  { value: "full-access", label: msg("Full access") },
];

/**
 * An agent's request to link another environment. This card links by address and pairing code;
 * picking one of the user's known machines is the connection settings' job.
 */
export const LinkRequestCard = Html.component({
  name: "LinkRequestCard",
  props: ThreadRow.cases.LinkRequest,
  model: Schema.Struct({
    address: Schema.NullOr(Schema.String),
    pairingCode: Schema.String,
    access: Schema.NullOr(Schema.String),
    error: Schema.NullOr(Schema.String),
  }),
  message: LinkCardMessage,
  reads: { i18n: I18n },
})
  .make({
    init: () => ({ address: null, pairingCode: "", access: null, error: null }),
    update: {
      UpdatedAddress: ($, { value }) => $.evolve({ address: value }),
      UpdatedPairingCode: ($, { value }) => $.evolve({ pairingCode: value }),
      SelectedAccess: ($, { value }) => $.evolve({ access: value }),
      PressedLink: ($) =>
        $.evolve({ error: null }).run(
          AnswerLink.make({
            threadId: $.props.threadId,
            itemId: $.props.id,
            decline: false,
            url: $.model.address ?? $.props.url,
            access: $.model.access ?? $.props.requestedAccess,
            pairingCode: $.model.pairingCode,
          }),
        ),
      PressedDecline: ($) =>
        $.evolve({ error: null }).run(
          AnswerLink.make({
            threadId: $.props.threadId,
            itemId: $.props.id,
            decline: true,
            url: "",
            access: "",
            pairingCode: "",
          }),
        ),
      SucceededAnswer: ($) => $.evolve({ pairingCode: "" }),
      FailedAnswer: ($, { message }) => $.evolve({ error: message }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const row = h.props;
      const targetName = linkRequestTargetName(row.url === "" ? {} : { url: row.url }, m);
      const display = linkRequestDisplay(
        {
          linkStatus: row.linkStatus as LinkRequestItem["linkStatus"],
          ...(row.url === "" ? {} : { url: row.url }),
          ...(row.linkedLabel === null ? {} : { linkedLabel: row.linkedLabel }),
          ...(row.linkedAccess === null
            ? {}
            : { linkedAccess: row.linkedAccess as AuthMcpClientAccess }),
          ...(row.failure === null ? {} : { failure: row.failure }),
        },
        row.local ? "local" : "inherited",
        (access) => m(ACCESS_OPTIONS.find((option) => option.value === access)?.label ?? access),
        m,
      );
      if (!row.pending || display.kind !== "pending") {
        return answered(
          h,
          m,
          m(msg`Link ${{ targetName }}`),
          row.pending ? (display.kind === "pending" ? "" : display.label) : row.statusLabel,
          LinkIcon,
        );
      }
      const busy = h.isRunning(AnswerLink);
      return Card.Root(h)
        .attr("aria-label", m(msg`Link ${{ targetName }}`))
        .class("gap-3 p-4 text-xs")
        .children(
          h.div
            .class("flex items-center gap-2 text-sm font-medium text-foreground")
            .children(
              h.span.class("text-muted-foreground").children(ThreadIcons.externalLink(h, 13)),
              h.span.children(m(msg`Link ${{ targetName }}`)),
            ),
          row.reason.length > 0 && h.p.class("text-muted-foreground").children(row.reason),
          h.div.class("grid gap-2 sm:grid-cols-2").children(
            Input(h, {
              value: model.address ?? row.url,
              size: "sm",
              onUpdate: (value) => LinkCardMessage.UpdatedAddress({ value }),
            })
              .attr("placeholder", "https://machine.example:3773")
              .attr("aria-label", m(msg("Address"))),
            Input(h, {
              value: model.pairingCode,
              size: "sm",
              onUpdate: (value) => LinkCardMessage.UpdatedPairingCode({ value }),
            })
              .attr("autocomplete", "off")
              .attr("placeholder", m(msg("Paste the code")))
              .attr("aria-label", m(msg("Pairing code"))),
          ),
          NativeSelect(h, {
            label: m(msg("Access")),
            size: "sm",
            value: model.access ?? row.requestedAccess,
            options: ACCESS_OPTIONS.map((option) => ({ ...option, label: m(option.label) })),
            onChange: (value) => LinkCardMessage.SelectedAccess({ value }),
          }),
          model.error !== null &&
            Alert(h, { variant: "error", size: "sm" }).children(m(model.error)),
          h.div.class("flex justify-end gap-1.5").children(
            Button(h, {
              variant: "ghost-muted",
              size: "xs",
              disabled: busy,
              onPress: LinkCardMessage.PressedDecline(),
            }).children(m(msg("Decline"))),
            Button(h, {
              variant: "default",
              size: "xs",
              disabled: busy || model.pairingCode.trim().length === 0,
              onPress: LinkCardMessage.PressedLink(),
            }).children(m(msg({ context: "verb, button that links two machines" })`Link`)),
          ),
        );
    },
  })
  .pipe(Component.provide(AnswerLink.layer));
