import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { DesktopSshPasswordPromptRequest } from "@t3tools/contracts/ipc";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { desktopBridge } from "../../lib/desktop.ts";
import { Button, Dialog, Input } from "../../ui/index.ts";

// apps/web's SshPasswordPromptDialog: the desktop's SSH process asks for a password or a
// verification code while it provisions or reconnects an SSH environment. Prompts queue and
// show one at a time.

const PromptRequest = Schema.Struct({
  requestId: Schema.String,
  destination: Schema.String,
  username: Schema.NullOr(Schema.String),
  prompt: Schema.String,
  expiresAt: Schema.String,
});

const SshPasswordPromptMessage = UiSchema.TaggedEnum({
  ReceivedPrompt: { request: PromptRequest },
  SettledPrompt: { requestId: Schema.String },
  Ticked: { now: Schema.Number },
  UpdatedPassword: { value: Schema.Redacted(Schema.String) },
  SubmittedPassword: {},
  PressedCancel: {},
  CompletedRespond: { requestId: Schema.String, error: Schema.NullOr(Schema.String) },
});

const emptyPassword = Redacted.make("");

const expiredMessage = () => msg("This SSH verification prompt expired. Try connecting again.");

class RespondSshPasswordPrompt extends Command.Service<RespondSshPasswordPrompt>()(
  "t3/RespondSshPasswordPrompt",
  {
    args: {
      requestId: Schema.String,
      password: Schema.NullOr(Schema.Redacted(Schema.String)),
      fallbackError: Schema.String,
    },
    success: SshPasswordPromptMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ requestId, password, fallbackError }) =>
      Effect.tryPromise({
        try: async () =>
          desktopBridge?.resolveSshPasswordPrompt(
            requestId,
            password === null ? null : Redacted.value(password),
          ),
        catch: (cause) => thrownErrorMessage(cause) ?? fallbackError,
      }).pipe(
        Effect.match({
          onSuccess: () => SshPasswordPromptMessage.CompletedRespond({ requestId, error: null }),
          onFailure: (error) => SshPasswordPromptMessage.CompletedRespond({ requestId, error }),
        }),
      ),
    ),
  );
}

const bridgeEvents = <A>(listen: (emit: (value: A) => void) => () => void): Stream.Stream<A> =>
  Stream.callback<A>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => listen((value) => Queue.offerUnsafe(queue, value))),
      (stop) => Effect.sync(stop),
    ),
  );

const describeTarget = (request: DesktopSshPasswordPromptRequest) =>
  request.username ? `${request.username}@${request.destination}` : request.destination;

const formatRemaining = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

export const SshPasswordPromptDialog = Html.component({
  name: "SshPasswordPromptDialog",
  props: Schema.Struct({}),
  model: Schema.Struct({
    queue: Schema.Array(PromptRequest),
    password: Schema.Redacted(Schema.String),
    responding: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
    /** Epoch milliseconds from the clock; 0 until the first tick. */
    now: Schema.Number,
  }),
  message: SshPasswordPromptMessage,
  reads: { i18n: I18n },
  restore: false,
})
  .make({
    init: () => ({ queue: [], password: emptyPassword, responding: false, error: null, now: 0 }),
    subscriptions: ({ model }) =>
      desktopBridge === undefined
        ? []
        : [
            Subscription.make(
              "ssh-password-prompts",
              bridgeEvents<DesktopSshPasswordPromptRequest>((emit) =>
                desktopBridge!.onSshPasswordPrompt(emit),
              ).pipe(Stream.map((request) => SshPasswordPromptMessage.ReceivedPrompt({ request }))),
            ),
            Subscription.make(
              "ssh-password-prompts-settled",
              bridgeEvents<string>((emit) => desktopBridge!.onSshPasswordPromptSettled(emit)).pipe(
                Stream.map((requestId) => SshPasswordPromptMessage.SettledPrompt({ requestId })),
              ),
            ),
            model.queue.length > 0 &&
              Subscription.make(
                "ssh-password-prompt-clock",
                Stream.concat(
                  Stream.make(0),
                  Stream.fromSchedule(Schedule.spaced("1 second")),
                ).pipe(
                  Stream.mapEffect(() => Clock.currentTimeMillis),
                  Stream.map((now) => SshPasswordPromptMessage.Ticked({ now })),
                ),
              ),
          ],
    update: {
      ReceivedPrompt: ($, { request }) =>
        $.model.queue.some((queued) => queued.requestId === request.requestId)
          ? $.model
          : $.evolve({ queue: (queue) => [...queue, request] }),
      SettledPrompt: ($, { requestId }) => {
        const current = $.model.queue[0];
        const queue = $.model.queue.filter((request) => request.requestId !== requestId);
        return current?.requestId === requestId
          ? $.evolve({ queue, password: emptyPassword, error: null, responding: false })
          : $.evolve({ queue });
      },
      Ticked: ($, { now }) => $.evolve({ now }),
      UpdatedPassword: ($, { value }) => $.evolve({ password: value }),
      SubmittedPassword: ($) => {
        const current = $.model.queue[0];
        if (current === undefined || $.model.responding) return $.model;
        const m = messagesFor($.reads.i18n.locale);
        if (isExpired(current, $.model.now)) return $.evolve({ error: m(expiredMessage()) });
        return $.evolve({ responding: true, error: null }).run(
          RespondSshPasswordPrompt.make({
            requestId: current.requestId,
            password: $.model.password,
            fallbackError: m(msg("SSH verification prompt failed.")),
          }),
        );
      },
      PressedCancel: ($) => {
        const current = $.model.queue[0];
        if (current === undefined || $.model.responding) return $.model;
        const dismissed = $.evolve({
          queue: (queue) => queue.slice(1),
          password: emptyPassword,
          error: null,
        });
        if (isExpired(current, $.model.now)) return dismissed;
        const m = messagesFor($.reads.i18n.locale);
        return dismissed.run(
          RespondSshPasswordPrompt.make({
            requestId: current.requestId,
            password: null,
            fallbackError: m(msg("SSH verification prompt failed.")),
          }).pipe(Command.asNoop),
        );
      },
      CompletedRespond: ($, { requestId, error }) => {
        if ($.model.queue[0]?.requestId !== requestId) return $.evolve({ responding: false });
        if (error === null) {
          return $.evolve({
            queue: (queue) => queue.slice(1),
            password: emptyPassword,
            error: null,
            responding: false,
          });
        }
        const m = messagesFor($.reads.i18n.locale);
        const expired = error.includes("expired") || error.includes("no longer pending");
        return $.evolve({ responding: false, error: expired ? m(expiredMessage()) : error });
      },
    },
    view: (h, model) => {
      const request = model.queue[0];
      if (request === undefined) return h.div.class("hidden");
      const m = messagesFor(h.reads.i18n.locale);
      const expired = isExpired(request, model.now);
      const expiresAt = Date.parse(request.expiresAt);
      const remaining =
        model.now === 0 || !Number.isFinite(expiresAt)
          ? null
          : formatRemaining(Math.ceil(Math.max(0, expiresAt - model.now) / 1_000));
      const error = expired ? m(expiredMessage()) : model.error;
      return Dialog.Root(h, {
        key: request.requestId,
        props: { open: true },
        onEmit: Dialog.events(h, { onClose: () => SshPasswordPromptMessage.PressedCancel() }),
        view: (dialog) =>
          Dialog.Content(h, dialog, {
            size: "md",
            showClose: false,
            resolve: m,
            children: [
              Dialog.Header(h).children(
                Dialog.Title(h, dialog).children(m(msg("SSH verification required"))),
                Dialog.Description(h, dialog).children(
                  m(
                    msg`Enter the password or verification code required by ${{ target: describeTarget(request) }}. T3 Code passes your response to the local SSH process and keeps it in memory to reuse for this host. T3 Code does not write it to disk.`,
                  ),
                ),
              ),
              Dialog.Panel(h).children(
                h.form
                  .attr("id", `ssh-password-${request.requestId}`)
                  .class("space-y-3")
                  .on("submit", SshPasswordPromptMessage.SubmittedPassword())
                  .children(
                    h.div.class("space-y-2").children(
                      h.div
                        .class("flex items-center justify-between gap-3")
                        .children(
                          h.label
                            .attr("for", `ssh-password-input-${request.requestId}`)
                            .class("text-sm font-medium text-foreground")
                            .children(request.prompt),
                          remaining === null
                            ? null
                            : h.span
                                .class(
                                  expired
                                    ? "shrink-0 text-xs font-medium text-destructive"
                                    : "shrink-0 text-xs text-muted-foreground",
                                )
                                .children(expired ? m(msg("Expired")) : remaining),
                        ),
                      Input(h, {
                        value: Redacted.value(model.password),
                        disabled: model.responding || expired,
                        onUpdate: (value) =>
                          SshPasswordPromptMessage.UpdatedPassword({ value: Redacted.make(value) }),
                      })
                        .attr("type", "password")
                        .attr("id", `ssh-password-input-${request.requestId}`)
                        .attr("name", "ssh-password")
                        .attr("autocomplete", "current-password")
                        .attr("autofocus", ""),
                    ),
                    error === null
                      ? h.p
                          .class("text-sm text-muted-foreground")
                          .children(
                            m(
                              msg(
                                "SSH keys may replace a password, but your server can still require a verification code.",
                              ),
                            ),
                          )
                      : // The key gives the error its own element, so it is announced as a new alert.
                        h.p
                          .key("error")
                          .attr("role", "alert")
                          .class("text-sm text-destructive")
                          .children(error),
                  ),
              ),
              Dialog.Footer(h).children(
                Button(h, {
                  variant: "outline",
                  disabled: model.responding,
                  onPress: SshPasswordPromptMessage.PressedCancel(),
                }).children(expired ? m(msg("Dismiss")) : m(msg("Cancel"))),
                Button(h, {
                  type: "submit",
                  disabled: model.responding || expired,
                })
                  .attr("form", `ssh-password-${request.requestId}`)
                  .children(m(msg("Continue"))),
              ),
            ],
          }),
      });
    },
  })
  .pipe(Component.provide([RespondSshPasswordPrompt.layer]));

function isExpired(request: typeof PromptRequest.Type, now: number): boolean {
  const expiresAt = Date.parse(request.expiresAt);
  return now !== 0 && Number.isFinite(expiresAt) && now >= expiresAt;
}
