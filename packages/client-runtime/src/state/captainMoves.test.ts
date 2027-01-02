import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CaptainLinkedThreadError } from "@t3tools/contracts/peerLink";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import { type CaptainMoveClient, sendCaptainMoves } from "./captainMoves.ts";

const here = EnvironmentId.make("here");
const there = EnvironmentId.make("there");
const captain = { environmentId: here, threadId: ThreadId.make("captain") };
const local = { environmentId: here, threadId: ThreadId.make("local") };
const remote = ["a", "b"].map((id) => ({ environmentId: there, threadId: ThreadId.make(id) }));
const failed = (reason: CaptainLinkedThreadError["reason"]) =>
  AsyncResult.failure<never, unknown>(
    Cause.fail(new CaptainLinkedThreadError({ reason, message: reason })),
  );

const client = (overrides: Partial<CaptainMoveClient>) => {
  const calls: string[] = [];
  const moves: CaptainMoveClient = {
    assign: async ({ threadId }, move) => {
      calls.push(`assign ${threadId} ${JSON.stringify(move)}`);
      return AsyncResult.success(undefined);
    },
    moveLinked: async (_captain, { threadId }, move) => {
      calls.push(`${move} ${threadId}`);
      return AsyncResult.success({ settled: true });
    },
    claimOf: () => "claim",
    offerLink: async () => {
      calls.push("offer");
      return false;
    },
    ...overrides,
  };
  return { calls, moves };
};
const tags = (results: Awaited<ReturnType<typeof sendCaptainMoves>>) =>
  results.map((result) => result._tag);

describe("moving threads to a captain on another machine", () => {
  it("asks for the link once, then moves only what waited for it", async () => {
    let linked = false;
    const { calls, moves } = client({});
    const results = await sendCaptainMoves(
      [local, ...remote],
      { to: captain },
      {
        ...moves,
        moveLinked: async (...args) => (linked ? moves.moveLinked(...args) : failed("link_access")),
        offerLink: async (need) => {
          expect(need).toEqual({ captainEnvironmentId: here, threadEnvironmentId: there });
          calls.push("offer");
          return (linked = true);
        },
      },
    );
    expect(calls).toEqual(['assign local {"to":"captain"}', "offer", "take a", "take b"]);
    expect(tags(results)).toEqual(["Success", "Success", "Success"]);
  });

  it("reports nothing when the user declines, and asks nothing a link cannot fix", async () => {
    const declined = client({ moveLinked: async () => failed("link_missing") });
    expect(tags(await sendCaptainMoves(remote, { to: captain }, declined.moves))).toEqual([
      "Declined",
      "Declined",
    ]);
    expect(declined.calls).toEqual(["offer"]);
    const old = client({ moveLinked: async () => failed("incompatible") });
    expect(tags(await sendCaptainMoves(remote, { to: captain }, old.moves))).toEqual([
      "Failure",
      "Failure",
    ]);
    expect(old.calls).toEqual([]);
  });

  it("releases on the thread's machine when the captain's cannot confirm it", async () => {
    const [thread] = remote;
    for (const answer of [AsyncResult.success({ settled: false }), failed("unreachable")]) {
      const { calls, moves } = client({ moveLinked: async () => answer });
      expect(tags(await sendCaptainMoves([thread!], { from: captain }, moves))).toEqual([
        "Success",
      ]);
      expect(calls).toEqual(['assign a {"release":"claim"}']);
    }
    const settled = client({});
    await sendCaptainMoves([thread!], { from: captain }, settled.moves);
    expect(settled.calls).toEqual(["give_back a"]);
  });
});
