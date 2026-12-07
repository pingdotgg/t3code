import { EnvironmentId, type PluginBoardMoveInput } from "@t3tools/contracts";
import { Cause } from "effect";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { createBoardMoveQueue } from "./boardMoveQueue";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");

const move = (slug: string, expectedRevision: number): PluginBoardMoveInput => ({
  edit: { kind: "move", slug, lane: "now", index: 2 },
  expectedRevision,
});

const ok = (revision: number) => AsyncResult.success({ revision });

function sender() {
  const calls: Array<{
    readonly input: PluginBoardMoveInput;
    readonly reply: (result: ReturnType<typeof ok> | ReturnType<typeof refused>) => void;
  }> = [];
  const arrivals: Array<PromiseWithResolvers<void>> = [];
  const arrival = (index: number) => (arrivals[index] ??= Promise.withResolvers<void>());
  const send = (input: PluginBoardMoveInput) => {
    const reply = Promise.withResolvers<ReturnType<typeof ok> | ReturnType<typeof refused>>();
    calls.push({ input, reply: reply.resolve });
    arrival(calls.length - 1).resolve();
    return reply.promise;
  };
  return { calls, send, arrived: (index: number) => arrival(index).promise };
}

const refused = () => AsyncResult.failure<never, string>(Cause.fail("refused"));

describe("createBoardMoveQueue", () => {
  it("sends mixed edits in call order with the last acknowledged revision", async () => {
    const enqueue = createBoardMoveQueue();
    const { calls, send, arrived } = sender();

    const first = enqueue(
      envA,
      { edit: { kind: "add", slug: "alpha" }, expectedRevision: 0 },
      send,
    );
    const second = enqueue(envA, move("alpha", 0), send);
    const third = enqueue(
      envA,
      { edit: { kind: "remove", slug: "alpha" }, expectedRevision: 0 },
      send,
    );
    const fourth = enqueue(
      envA,
      { edit: { kind: "seen", slug: "alpha" }, expectedRevision: 0 },
      send,
    );
    await arrived(0);
    expect(calls.map((call) => call.input)).toStrictEqual([
      { edit: { kind: "add", slug: "alpha" }, expectedRevision: 0 },
    ]);

    const firstReply = ok(4);
    calls[0]!.reply(firstReply);
    await arrived(1);
    expect(calls[1]?.input).toStrictEqual({
      edit: { kind: "move", slug: "alpha", lane: "now", index: 2 },
      expectedRevision: 4,
    });

    const secondReply = ok(5);
    calls[1]!.reply(secondReply);
    await arrived(2);
    expect(calls[2]?.input).toStrictEqual({
      edit: { kind: "remove", slug: "alpha" },
      expectedRevision: 5,
    });

    const thirdReply = ok(6);
    calls[2]!.reply(thirdReply);
    await arrived(3);
    expect(calls[3]?.input).toStrictEqual({
      edit: { kind: "seen", slug: "alpha" },
      expectedRevision: 6,
    });
    const fourthReply = ok(6);
    calls[3]!.reply(fourthReply);
    expect(await Promise.all([first, second, third, fourth])).toStrictEqual([
      firstReply,
      secondReply,
      thirdReply,
      fourthReply,
    ]);
  });

  it("keeps a later call's own revision when the live board is already ahead of the first reply", async () => {
    const enqueue = createBoardMoveQueue();
    const { calls, send, arrived } = sender();

    const first = enqueue(envA, move("alpha", 3), send);
    const second = enqueue(envA, move("bravo", 9), send);
    await arrived(0);
    calls[0]!.reply(ok(4));
    await arrived(1);
    expect(calls[1]!.input.expectedRevision).toBe(9);
    calls[1]!.reply(ok(10));
    await Promise.all([first, second]);
  });

  it("clears the carried revision after a refusal and still sends the next edit", async () => {
    const enqueue = createBoardMoveQueue();
    const { calls, send, arrived } = sender();

    const first = enqueue(envA, move("alpha", 3), send);
    const second = enqueue(envA, move("bravo", 3), send);
    const third = enqueue(envA, move("charlie", 3), send);
    await arrived(0);
    calls[0]!.reply(ok(40));
    await arrived(1);
    expect(calls[1]?.input.expectedRevision).toBe(40);
    const refusal = refused();
    calls[1]!.reply(refusal);
    await arrived(2);
    expect(calls[2]?.input).toStrictEqual({
      edit: { kind: "move", slug: "charlie", lane: "now", index: 2 },
      expectedRevision: 3,
    });
    const thirdReply = ok(41);
    calls[2]!.reply(thirdReply);
    expect(await second).toStrictEqual(refusal);
    expect(await third).toStrictEqual(thirdReply);
    await first;
  });

  it("still sends the next edit with the last acknowledged revision after a sender rejects", async () => {
    const enqueue = createBoardMoveQueue();
    const { calls, send, arrived } = sender();
    const error = new Error("transport closed");
    const first = enqueue(envA, move("alpha", 3), send);
    const second = enqueue(envA, move("bravo", 3), async () => {
      throw error;
    });
    const observedRejection = expect(second).rejects.toBe(error);
    const third = enqueue(envA, move("charlie", 3), send);
    await arrived(0);
    calls[0]!.reply(ok(40));
    await observedRejection;
    await arrived(1);
    expect(calls[1]?.input).toStrictEqual({
      edit: { kind: "move", slug: "charlie", lane: "now", index: 2 },
      expectedRevision: 40,
    });
    calls[1]!.reply(ok(41));
    await Promise.all([first, third]);
  });

  it("does not wait on another environment", async () => {
    const enqueue = createBoardMoveQueue();
    const { calls, send, arrived } = sender();

    const first = enqueue(envA, move("alpha", 3), send);
    const other = enqueue(envB, move("bravo", 7), send);
    await arrived(1);
    expect(calls.map((call) => call.input)).toEqual([move("alpha", 3), move("bravo", 7)]);
    calls[0]!.reply(ok(4));
    calls[1]!.reply(ok(8));
    await Promise.all([first, other]);
  });

  it("forgets the acknowledged revision once the queue is idle", async () => {
    const enqueue = createBoardMoveQueue();
    const { calls, send, arrived } = sender();

    const first = enqueue(envA, move("alpha", 3), send);
    await arrived(0);
    calls[0]!.reply(ok(40));
    await first;

    const later = enqueue(envA, move("bravo", 1), send);
    await arrived(1);
    expect(calls[1]!.input.expectedRevision).toBe(1);
    calls[1]!.reply(ok(2));
    await later;
  });
});
