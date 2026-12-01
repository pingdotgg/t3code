import { EnvironmentId, type PluginBoardMoveInput } from "@t3tools/contracts";
import { Cause } from "effect";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { createBoardMoveQueue } from "./boardMoveQueue";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");

const move = (slug: string, expectedRevision: number): PluginBoardMoveInput => ({
  slug,
  column: "now",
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
  it("sends a second move on the same environment after the first, at the revision the first reached", async () => {
    const enqueue = createBoardMoveQueue();
    const { calls, send, arrived } = sender();

    const first = enqueue(envA, move("alpha", 3), send);
    const second = enqueue(envA, move("bravo", 3), send);
    await arrived(0);
    expect(calls.map((call) => call.input.slug)).toEqual(["alpha"]);

    calls[0]!.reply(ok(4));
    await arrived(1);
    expect(calls.map((call) => call.input)).toEqual([move("alpha", 3), move("bravo", 4)]);

    calls[1]!.reply(ok(5));
    expect(await first).toEqual(ok(4));
    expect(await second).toEqual(ok(5));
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

  it("still sends the next move after the first is refused, without carrying its revision", async () => {
    const enqueue = createBoardMoveQueue();
    const { calls, send, arrived } = sender();

    const first = enqueue(envA, move("alpha", 3), send);
    const second = enqueue(envA, move("bravo", 3), send);
    await arrived(0);
    calls[0]!.reply(refused());
    await arrived(1);
    expect(calls[1]!.input).toEqual(move("bravo", 3));
    calls[1]!.reply(ok(4));
    expect((await first)._tag).toBe("Failure");
    expect((await second)._tag).toBe("Success");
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
