import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import { Button } from "./Button.ts";
import * as Dialog from "./Dialog.ts";

// `window.confirm` as an Effect: `Confirm.ask({ title })` works from a Mount body or a Command.
// App renders `Confirm.Host(h)` once; each `ask` queues behind the open one. With no Host
// mounted, `ask` falls back to `window.confirm` (false without a window), like apps/web's
// confirmDialog.ts store, which this module-scoped bridge mirrors.

export interface ConfirmOptions {
  readonly title: string;
  readonly description?: string | undefined;
  readonly confirmLabel?: string | undefined;
  readonly cancelLabel?: string | undefined;
  readonly destructive?: boolean | undefined;
}

const ConfirmRequest = Schema.Struct({
  id: Schema.Number,
  title: Schema.String,
  description: Schema.optional(Schema.String),
  confirmLabel: Schema.optional(Schema.String),
  cancelLabel: Schema.optional(Schema.String),
  destructive: Schema.optional(Schema.Boolean),
});
type ConfirmRequest = typeof ConfirmRequest.Type;

type HostEvent =
  | { readonly _tag: "Requested"; readonly request: ConfirmRequest }
  | { readonly _tag: "Withdrawn"; readonly id: number };

const hosts = new Set<(event: HostEvent) => void>();
const pending = new Map<number, (answer: boolean) => void>();
let nextId = 0;

const fallbackConfirm = (options: ConfirmOptions) =>
  Effect.sync(() =>
    typeof window === "undefined" || typeof window.confirm !== "function"
      ? false
      : window.confirm(
          options.description === undefined
            ? options.title
            : `${options.title}\n${options.description}`,
        ),
  );

/** Asks the user and waits for the answer; interrupting it withdraws the question. */
export const ask = (options: ConfirmOptions): Effect.Effect<boolean> =>
  Effect.suspend(() => {
    if (hosts.size === 0) return fallbackConfirm(options);
    const id = (nextId += 1);
    return Effect.callback<boolean>((resume) => {
      pending.set(id, (answer) => resume(Effect.succeed(answer)));
      const request: ConfirmRequest = { id, ...options };
      for (const host of hosts) host({ _tag: "Requested", request });
      return Effect.sync(() => {
        if (!pending.delete(id)) return;
        for (const host of hosts) host({ _tag: "Withdrawn", id });
      });
    });
  });

const answer = (id: number, value: boolean) => {
  const resume = pending.get(id);
  pending.delete(id);
  resume?.(value);
};

const hostEvents: Stream.Stream<HostEvent> = Stream.callback<HostEvent>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const listener = (event: HostEvent) => {
        Queue.offerUnsafe(queue, event);
      };
      hosts.add(listener);
      return listener;
    }),
    (listener) => Effect.sync(() => hosts.delete(listener)),
  ),
);

const ConfirmHostMessage = UiSchema.TaggedEnum({
  ReceivedRequest: { request: ConfirmRequest },
  WithdrewRequest: { id: Schema.Number },
  PressedConfirm: {},
  PressedCancel: {},
  RequestedCloseDialog: {},
});

const SendAnswer = Command.make(
  "SendAnswer",
  { args: { id: Schema.Number, answer: Schema.Boolean } },
  ({ id, answer: value }) => Effect.sync(() => (answer(id, value), Component.noop)),
);

const ConfirmHostModel = Schema.Struct({
  queue: Schema.Array(ConfirmRequest),
  /** The last request shown, kept so the dialog's exit transition has content. */
  shown: Schema.NullOr(ConfirmRequest),
});

const answered = ($: {
  readonly model: typeof ConfirmHostModel.Type;
}): { readonly model: typeof ConfirmHostModel.Type; readonly id: number } | null => {
  const head = $.model.queue[0];
  return head === undefined
    ? null
    : { model: { queue: $.model.queue.slice(1), shown: head }, id: head.id };
};

const ConfirmHost = Html.component({
  name: "ConfirmHost",
  model: ConfirmHostModel,
  message: ConfirmHostMessage,
  reads: { i18n: { owner: I18n, optional: true } },
  restore: false,
}).make({
  init: () => ({ queue: [], shown: null }),
  update: {
    ReceivedRequest: ($, { request }) =>
      $.evolve({ queue: (queue) => [...queue, request], shown: request }),
    WithdrewRequest: ($, { id }) =>
      $.evolve({ queue: (queue) => queue.filter((request) => request.id !== id) }),
    PressedConfirm: ($) => {
      const next = answered($);
      return next === null
        ? $.model
        : $.set(next.model).run(SendAnswer.make({ id: next.id, answer: true }));
    },
    PressedCancel: ($) => {
      const next = answered($);
      return next === null
        ? $.model
        : $.set(next.model).run(SendAnswer.make({ id: next.id, answer: false }));
    },
    RequestedCloseDialog: ($) => {
      const next = answered($);
      return next === null
        ? $.model
        : $.set(next.model).run(SendAnswer.make({ id: next.id, answer: false }));
    },
  },
  subscriptions: () => [
    Subscription.make(
      "confirm-requests",
      hostEvents.pipe(
        Stream.map((event) =>
          event._tag === "Requested"
            ? ConfirmHostMessage.ReceivedRequest({ request: event.request })
            : ConfirmHostMessage.WithdrewRequest({ id: event.id }),
        ),
      ),
    ),
  ],
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n?.locale);
    const request = model.queue[0] ?? model.shown;
    return Dialog.AlertRoot(h, {
      props: { open: model.queue.length > 0 },
      onEmit: Dialog.events(h, { onClose: () => ConfirmHostMessage.RequestedCloseDialog() }),
      view: (dialog) =>
        Dialog.AlertContent(h, dialog, {
          children: [
            Dialog.Header(h).children(
              Dialog.Title(h, dialog).children(request?.title ?? m(msg("Confirm action"))),
              request?.description === undefined
                ? null
                : Dialog.Description(h, dialog)
                    .class("whitespace-pre-line")
                    .children(request.description),
            ),
            Dialog.Footer(h).children(
              Button(h, {
                variant: "outline",
                onPress: ConfirmHostMessage.PressedCancel(),
              }).children(request?.cancelLabel ?? m(msg("Cancel"))),
              Button(h, {
                variant: request?.destructive ? "destructive" : "default",
                onPress: ConfirmHostMessage.PressedConfirm(),
              }).children(request?.confirmLabel ?? m(msg("Confirm"))),
            ),
          ],
        }),
    });
  },
});

/** The dialog that answers `ask`. Render it once, near the root. */
export const Host = <M>(h: Html.H<M>, options: { readonly key?: string | undefined } = {}) =>
  ConfirmHost(h, { key: options.key });
