import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, SlackChannelId, SlackUserId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

const server = vi.hoisted(() => ({ events: [] as ReadonlyArray<unknown> }));

// Stands in for the socket: the family under test sees the server's events through its transform.
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  createEnvironmentRpcSubscriptionAtomFamily: ((
    _runtime: unknown,
    options: { transform?: (stream: Stream.Stream<unknown>) => Stream.Stream<unknown> },
  ) =>
    () => {
      const stream = Stream.suspend(() => Stream.fromIterable(server.events));
      return options.transform ? options.transform(stream) : stream;
    }) as never,
}));

import { reviewAskAtomFamily } from "../../rpc/reviewAsk";

const threadId = ThreadId.make("thread-1");
const first = "https://gitlab.example.com/group/app/-/merge_requests/1";
const second = "https://gitlab.example.com/group/app/-/merge_requests/2";
const waiting = {
  threadId,
  prUrl: first,
  dismissed: false,
  ask: {
    reviewer: { slackUserId: SlackUserId.make("U0AF"), name: "Ada Fielding" },
    where: { kind: "dm" },
    channelId: SlackChannelId.make("D0AF"),
    state: "waiting",
    message: "Could you review this?",
    askedHeadSha: null,
    askedAt: "2026-12-01T09:00:00.000Z",
  },
};
const other = { threadId, prUrl: second, dismissed: true, ask: null };

describe("reviewAskAtomFamily", () => {
  it.effect("keeps each merge request's latest record when another one changes", () =>
    Effect.gen(function* () {
      const stopped = { ...waiting, ask: null };
      server.events = [waiting, other, stopped, waiting, other];
      const stream = reviewAskAtomFamily({
        environmentId: EnvironmentId.make("env"),
        input: { threadId },
      }) as unknown as Stream.Stream<ReadonlyMap<string, unknown>>;

      const values = yield* Stream.runCollect(stream);

      expect([...values.at(-1)!]).toEqual([
        [first, waiting],
        [second, other],
      ]);
      expect(values.at(2)?.get(first)).toEqual(stopped);
    }),
  );
});
