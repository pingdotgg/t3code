import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

// App owns the toasts, so its join-request toast's Review and dismissal reach HostRequestNotice
// through this inbox. Kept apart so App does not load the notice's chunk.

/** The prefix of HostRequestNotice's toast ids, which App gives a Review action. */
export const HOST_REQUEST_TOAST_PREFIX = "t3-connect-host-request:";

export const HostRequestToastChoice = Schema.Literals(["review", "dismiss"]);
export type HostRequestToastChoice = typeof HostRequestToastChoice.Type;

const make = () => {
  const takers = new Set<(choice: HostRequestToastChoice) => void>();
  return {
    deliver: (choice: HostRequestToastChoice) =>
      Effect.sync(() => {
        for (const take of takers) take(choice);
      }),
    receive: Stream.callback<HostRequestToastChoice>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const take = (choice: HostRequestToastChoice) => Queue.offerUnsafe(queue, choice);
          takers.add(take);
          return take;
        }),
        (take) => Effect.sync(() => void takers.delete(take)),
      ),
    ),
  };
};

/** One per window, so nothing provides it. */
export class HostRequestToastInbox extends Context.Reference<ReturnType<typeof make>>(
  "@t3tools/web-effect/components/cloud/HostRequestToastInbox",
  { defaultValue: make },
) {}

/** The join-request toast's Review was pressed, or the toast was dismissed. */
export const ChooseHostRequestToast = Command.make(
  "t3-connect/ChooseHostRequestToast",
  { args: { choice: HostRequestToastChoice } },
  ({ choice }) =>
    Effect.gen(function* () {
      const inbox = yield* HostRequestToastInbox;
      yield* inbox.deliver(choice);
      return Component.noop;
    }),
);
