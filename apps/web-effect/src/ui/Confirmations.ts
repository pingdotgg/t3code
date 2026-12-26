import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import * as ConfirmDialog from "./ConfirmDialog.ts";
import { Question } from "./ConfirmDialog.ts";

const Asked = Schema.Struct({ id: Schema.Number, question: Question });
type Asked = typeof Asked.Type;

type ConfirmationEvent =
  | { readonly _tag: "Asked"; readonly asked: Asked }
  | { readonly _tag: "Withdrew"; readonly id: number };

/**
 * Confirm questions from code that waits on the answer outside a component's update, such as an
 * MCP app's promise callbacks. A component that asks for itself owns a `ConfirmDialog.State`
 * instead. `ConfirmationsRelay`, rendered once, draws the questions in order.
 */
export class Confirmations extends Context.Service<
  Confirmations,
  {
    /** Waits for the answer; interrupting it withdraws the question. */
    readonly ask: (question: Question) => Effect.Effect<boolean>;
    readonly answer: (id: number, answer: boolean) => Effect.Effect<void>;
    readonly events: Stream.Stream<ConfirmationEvent>;
  }
>()("@t3tools/web-effect/ui/Confirmations") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<ConfirmationEvent>();
      const pending = new Map<number, Deferred.Deferred<boolean>>();
      let lastId = 0;
      const answer = (id: number, value: boolean) =>
        Effect.suspend(() => {
          const waiting = pending.get(id);
          pending.delete(id);
          return waiting === undefined ? Effect.void : Deferred.succeed(waiting, value);
        });
      const withdraw = (id: number) =>
        Effect.suspend(() =>
          pending.delete(id) ? Queue.offer(events, { _tag: "Withdrew", id }) : Effect.void,
        );
      return Confirmations.of({
        ask: Effect.fn("Confirmations.ask")(function* (question: Question) {
          const id = (lastId += 1);
          const waiting = yield* Deferred.make<boolean>();
          pending.set(id, waiting);
          yield* Queue.offer(events, { _tag: "Asked", asked: { id, question } });
          return yield* Deferred.await(waiting).pipe(Effect.onInterrupt(() => withdraw(id)));
        }),
        answer,
        events: Stream.fromQueue(events),
      });
    }),
  );
}

const RelayMessage = UiSchema.TaggedEnum({
  ReceivedQuestion: { asked: Asked },
  WithdrewQuestion: { id: Schema.Number },
  PressedConfirm: {},
  PressedCancel: {},
});

class SendAnswer extends Command.Service<SendAnswer>()("ui/Confirmations/SendAnswer", {
  args: { id: Schema.Number, answer: Schema.Boolean },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const confirmations = yield* Confirmations;
      return ({ id, answer }) => confirmations.answer(id, answer).pipe(Effect.as(Component.noop));
    }),
  );
}

const RelayModel = Schema.Struct({
  queue: Schema.Array(Asked),
  /** The last question shown, kept so the dialog's exit transition has its text. */
  shown: Schema.NullOr(Question),
});

const answered = (model: typeof RelayModel.Type, answer: boolean) => {
  const [head, ...rest] = model.queue;
  return head === undefined
    ? null
    : {
        model: { queue: rest, shown: head.question },
        command: SendAnswer.make({ id: head.id, answer }),
      };
};

const relayed = [
  Subscription.make(
    "confirmations",
    Stream.unwrap(Confirmations.useSync((service) => service.events)).pipe(
      Stream.map((event) =>
        event._tag === "Asked"
          ? RelayMessage.ReceivedQuestion({ asked: event.asked })
          : RelayMessage.WithdrewQuestion({ id: event.id }),
      ),
    ),
  ),
];

/** Draws the `Confirmations` questions, one at a time. Render it once, near the root. */
export const ConfirmationsRelay = Html.component({
  name: "ConfirmationsRelay",
  model: RelayModel,
  message: RelayMessage,
  reads: { i18n: I18n },
  restore: false,
})
  .make({
    init: () => ({ queue: [], shown: null }),
    update: {
      ReceivedQuestion: ($, { asked }) =>
        $.evolve({
          queue: (queue) => [...queue, asked],
          shown: (shown) => ($.model.queue.length === 0 ? asked.question : shown),
        }),
      WithdrewQuestion: ($, { id }) =>
        $.evolve({
          queue: (queue) => queue.filter((asked) => asked.id !== id),
          shown: (shown) => ($.model.queue[0]?.id === id ? $.model.queue[0].question : shown),
        }),
      PressedConfirm: ($) => {
        const next = answered($.model, true);
        return next === null ? $.model : $.set(next.model).run(next.command);
      },
      PressedCancel: ($) => {
        const next = answered($.model, false);
        return next === null ? $.model : $.set(next.model).run(next.command);
      },
    },
    subscriptions: () => relayed,
    view: (h, model) =>
      ConfirmDialog.Root(h, {
        m: messagesFor(h.reads.i18n.locale),
        state: {
          open: model.queue.length > 0,
          question: model.queue[0]?.question ?? model.shown ?? { title: "" },
        },
        onConfirm: RelayMessage.PressedConfirm(),
        onCancel: RelayMessage.PressedCancel(),
      }),
  })
  .pipe(Component.provide(SendAnswer.layer));
