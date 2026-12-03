import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  type JarvisToday,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as RpcTest from "effect/rpc/RpcTest";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";

const jarvisMethods = [
  WS_METHODS.jarvisGetToday,
  WS_METHODS.jarvisSubscribeToday,
  WS_METHODS.jarvisStartToday,
] as const;

const today: JarvisToday = {
  environmentId: EnvironmentId.make("environment-desk"),
  day: "2026-12-01",
  today: ThreadId.make("thread-today"),
  previous: [{ day: "2026-11-30", threadId: ThreadId.make("thread-yesterday") }],
  morning: null,
  status: { availability: "ready", detail: null },
};
const started = { threadId: ThreadId.make("thread-today"), created: true };

it.effect("lets read-only clients see today's thread and only operators start it", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
          (typeof jarvisMethods)[number]
        > => !(jarvisMethods as ReadonlyArray<string>).includes(tag),
      ),
    );
    const handled: Array<string> = [];
    const record = (method: string) =>
      Effect.sync(() => {
        handled.push(method);
      });
    const handlers = group.toLayer({
      [WS_METHODS.jarvisGetToday]: () => record("get").pipe(Effect.as(today)),
      [WS_METHODS.jarvisSubscribeToday]: () => Stream.make(today),
      [WS_METHODS.jarvisStartToday]: () => record("start").pipe(Effect.as(started)),
    });

    const reader = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
    );
    expect(yield* reader[WS_METHODS.jarvisGetToday]({})).toEqual(today);
    expect(yield* Stream.runCollect(reader[WS_METHODS.jarvisSubscribeToday]({}))).toEqual([today]);
    expect(yield* Effect.flip(reader[WS_METHODS.jarvisStartToday]({}))).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredScope: AuthOrchestrationOperateScope,
      requiredPermission: AuthOrchestrationOperateScope,
    });
    expect(handled).toEqual(["get"]);

    const operator = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationOperateScope])),
      ),
    );
    expect(yield* operator[WS_METHODS.jarvisStartToday]({})).toEqual(started);
    expect(handled).toEqual(["get", "start"]);
    expect(yield* Effect.flip(operator[WS_METHODS.jarvisGetToday]({}))).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredScope: AuthOrchestrationReadScope,
    });
    expect(
      yield* Stream.runCollect(operator[WS_METHODS.jarvisSubscribeToday]({})).pipe(Effect.flip),
    ).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredScope: AuthOrchestrationReadScope,
    });
  }),
);
