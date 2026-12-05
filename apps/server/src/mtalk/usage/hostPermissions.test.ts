import {
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";
import { usageHostRecord } from "./hostFile.ts";

it.effect(
  "both usage host mutations require access management and do not run on refused calls",
  () =>
    Effect.gen(function* () {
      const tested = [WS_METHODS.mtalkUsageHostSet, WS_METHODS.mtalkUsageHostClear] as const;
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (
            tag,
          ): tag is Exclude<
            keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
            (typeof tested)[number]
          > => !(tested as ReadonlyArray<string>).includes(tag),
        ),
      );
      let writes = 0;
      const savedAt = "2026-12-04T00:00:00.000Z";
      const handlers = group.toLayer({
        [WS_METHODS.mtalkUsageHostSet]: ({ environmentId }) =>
          Effect.sync(() => {
            writes++;
            return usageHostRecord(environmentId, "Cedar Mac", savedAt);
          }),
        [WS_METHODS.mtalkUsageHostClear]: () =>
          Effect.sync(() => {
            writes++;
            return usageHostRecord(null, null, savedAt);
          }),
      });
      const reader = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
      );
      const input = { environmentId: EnvironmentId.make("cedar") };
      expect(yield* reader[WS_METHODS.mtalkUsageHostSet](input).pipe(Effect.flip)).toMatchObject({
        requiredPermission: AuthAccessWriteScope,
      });
      expect(yield* reader[WS_METHODS.mtalkUsageHostClear]().pipe(Effect.flip)).toMatchObject({
        requiredPermission: AuthAccessWriteScope,
      });
      expect(writes).toBe(0);
      const manager = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthAccessWriteScope]))),
      );
      expect(yield* manager[WS_METHODS.mtalkUsageHostSet](input)).toMatchObject(input);
      expect(yield* manager[WS_METHODS.mtalkUsageHostClear]()).toMatchObject({
        environmentId: null,
      });
      expect(writes).toBe(2);
    }).pipe(Effect.scoped),
);
