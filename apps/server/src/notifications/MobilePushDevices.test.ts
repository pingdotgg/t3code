import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  MobilePushRegistration,
  WS_METHODS,
} from "@l3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ServedWsRpcGroup } from "../rpcGroup.ts";
import { layer, MAX_MOBILE_PUSH_DEVICES, MobilePushDevices } from "./MobilePushDevices.ts";

const PHONE = AuthSessionId.make("session-phone");
const TABLET = AuthSessionId.make("session-tablet");

const insertSession = (sessionId: string, revokedAt: string | null = null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at, revoked_at)
      VALUES (${sessionId}, 'device', '[]', 'browser-session-cookie',
        '2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', ${revokedAt})
    `;
  });

const testLayer = layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

describe("MobilePushDevices", () => {
  it.effect("registers, replaces a device's token, and unregisters it", () =>
    Effect.gen(function* () {
      yield* insertSession(PHONE);
      const devices = yield* MobilePushDevices;
      yield* devices.register({
        deviceId: "phone",
        pushToken: "ExponentPushToken[old]",
        sessionId: PHONE,
      });
      yield* devices.register({
        deviceId: "phone",
        pushToken: "ExponentPushToken[new]",
        sessionId: PHONE,
      });
      // The session's expiry passed long ago: a renewable session is still alive.
      expect(yield* devices.listTokens).toEqual(["ExponentPushToken[new]"]);

      yield* devices.unregister("phone");
      expect(yield* devices.listTokens).toEqual([]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("skips devices whose session was revoked and keeps one row per token", () =>
    Effect.gen(function* () {
      yield* insertSession(PHONE);
      yield* insertSession(TABLET, "2026-01-02T00:00:00.000Z");
      const devices = yield* MobilePushDevices;
      yield* devices.register({
        deviceId: "tablet",
        pushToken: "ExponentPushToken[t]",
        sessionId: TABLET,
      });
      yield* devices.register({
        deviceId: "old-install",
        pushToken: "ExponentPushToken[p]",
        sessionId: PHONE,
      });
      yield* devices.register({
        deviceId: "reinstall",
        pushToken: "ExponentPushToken[p]",
        sessionId: PHONE,
      });
      expect(yield* devices.listTokens).toEqual(["ExponentPushToken[p]"]);

      yield* devices.removeTokens(["ExponentPushToken[p]"]);
      expect(yield* devices.listTokens).toEqual([]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("keeps at most one Expo batch of devices", () =>
    Effect.gen(function* () {
      yield* insertSession(PHONE);
      const devices = yield* MobilePushDevices;
      for (let index = 0; index <= MAX_MOBILE_PUSH_DEVICES; index += 1) {
        yield* devices.register({
          deviceId: `device-${index}`,
          pushToken: `ExponentPushToken[${index}]`,
          sessionId: PHONE,
        });
      }
      expect(yield* devices.listTokens).toHaveLength(MAX_MOBILE_PUSH_DEVICES);
    }).pipe(Effect.provide(testLayer)),
  );
});

it.effect("lets only a session that can read threads register or unregister a device", () =>
  Effect.gen(function* () {
    const tested = [WS_METHODS.mobilePushRegister, WS_METHODS.mobilePushUnregister] as const;
    const group = ServedWsRpcGroup.omit(
      ...[...ServedWsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
          (typeof tested)[number]
        > => !(tested as ReadonlyArray<string>).includes(tag),
      ),
    );
    const handled: string[] = [];
    const handlers = Layer.mergeAll(
      group.toLayerHandler(WS_METHODS.mobilePushRegister, ({ deviceId }) =>
        Effect.sync(() => void handled.push(`register:${deviceId}`)),
      ),
      group.toLayerHandler(WS_METHODS.mobilePushUnregister, ({ deviceId }) =>
        Effect.sync(() => void handled.push(`unregister:${deviceId}`)),
      ),
    );
    const registration = { deviceId: "phone", pushToken: "ExponentPushToken[abc]" };

    const outsider = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([]))),
    );
    expect(
      yield* outsider[WS_METHODS.mobilePushRegister](registration).pipe(Effect.flip),
    ).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthOrchestrationReadScope,
    });
    expect(
      yield* outsider[WS_METHODS.mobilePushUnregister]({ deviceId: "phone" }).pipe(Effect.flip),
    ).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
    expect(handled).toEqual([]);

    const reader = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
    );
    yield* reader[WS_METHODS.mobilePushRegister](registration);
    yield* reader[WS_METHODS.mobilePushUnregister]({ deviceId: "phone" });
    expect(handled).toEqual(["register:phone", "unregister:phone"]);
  }).pipe(Effect.scoped),
);

it("accepts only Expo push tokens", () => {
  const decode = Schema.decodeUnknownOption(MobilePushRegistration);
  expect(decode({ deviceId: "d", pushToken: "ExponentPushToken[abc]" })._tag).toBe("Some");
  expect(decode({ deviceId: "d", pushToken: "ExpoPushToken[abc]" })._tag).toBe("Some");
  expect(decode({ deviceId: "d", pushToken: "a1b2c3-native-apns-token" })._tag).toBe("None");
});
