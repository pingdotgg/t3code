import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { ThreadId, WS_METHODS } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { FilesApi, layer } from "./FilesApi.ts";
import * as T3Rpc from "./T3Rpc.ts";
import * as T3RpcFixtures from "./T3Rpc.test-fixtures.ts";

const snapshot = (overrides: Record<string, unknown>) => ({
  threadId: "thread-1",
  terminalId: "default",
  cwd: "/repo",
  worktreePath: null,
  status: "running",
  pid: 1,
  history: "",
  exitCode: null,
  exitSignal: null,
  label: "zsh",
  updatedAt: "2026-12-07T10:00:00.000Z",
  sessionGeneration: "gen-1",
  ...overrides,
});

it.effect("a re-attach resumes after the last output drawn and appends what it missed", () =>
  Effect.gen(function* () {
    const inputs: Array<Record<string, unknown>> = [];
    const replies = [
      [
        { type: "snapshot", snapshot: snapshot({ history: "$ ", sequence: 3 }) },
        { type: "output", data: "ls\r\n", sequence: 4 },
      ],
      [
        {
          type: "snapshot",
          snapshot: snapshot({ history: "a.ts\r\n", sequence: 5, incremental: true }),
        },
      ],
    ];
    const client = {
      [WS_METHODS.subscribeTerminalMetadata]: () => Stream.empty,
      [WS_METHODS.terminalAttach]: (input: Record<string, unknown>) => {
        inputs.push(input);
        return Stream.fromIterable(replies[inputs.length - 1] ?? []);
      },
    } as unknown as WsRpcProtocolClient;
    const rpc = Layer.effect(
      T3Rpc.T3Rpc,
      Effect.map(T3Rpc.T3Rpc, (current) => ({
        ...current,
        // Two sessions in a row, as after a reconnect.
        follow: <A, E>(run: (client: WsRpcProtocolClient) => Stream.Stream<A, E>) =>
          Stream.concat(run(client), run(client)),
      })),
    ).pipe(Layer.provide(T3RpcFixtures.layerUnavailable));
    const files = yield* FilesApi.pipe(Effect.provide(layer.pipe(Layer.provide(rpc))));

    const events = yield* Stream.runCollect(
      files.terminalAttach({
        threadId: ThreadId.make("thread-1"),
        terminalId: "default",
        cwd: "/repo",
        cols: 80,
        rows: 24,
      }),
    );

    assert.strictEqual(inputs[0]?.afterSequence, undefined);
    assert.deepInclude(inputs[1], { sessionGeneration: "gen-1", afterSequence: 4, resume: true });
    assert.deepStrictEqual(
      events.map((event) => event._tag),
      ["Reset", "Output", "Output"],
    );
    assert.deepInclude(events[2], { data: "a.ts\r\n" });
  }),
);
