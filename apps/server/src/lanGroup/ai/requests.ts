import { LanGroupError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { LanGroupJobRequests } from "../ports/LanGroupAi.ts";

/**
 * What an AI at work waits on a person for, mirrored into the group, on the host. Placeholder
 * until the requests are stored: nothing is pending and replies stay in the chat.
 */
export const makeJobRequests = Effect.succeed(
  LanGroupJobRequests.of({
    handleCommand: Effect.fn("LanGroupJobRequests.handleCommand")(function* () {
      return yield* new LanGroupError({
        message: "This group's host cannot take AI requests yet.",
        code: "unavailable",
      });
    }),
    list: Effect.fn("LanGroupJobRequests.list")(function* () {
      return yield* Effect.succeed([]);
    }),
    onHumanMessage: Effect.fn("LanGroupJobRequests.onHumanMessage")(function* () {
      yield* Effect.void;
    }),
  }),
);
