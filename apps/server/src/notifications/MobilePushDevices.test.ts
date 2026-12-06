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
import * as TestClock from "effect/testing/TestClock";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ServedWsRpcGroup } from "../rpcGroup.ts";
import {
  layer,
  MAX_MOBILE_PUSH_DEVICES_PER_SESSION,
  MobilePushDevices,
} from "./MobilePushDevices.ts";

const PHONE = AuthSessionId.make("session-phone");
const TABLET = AuthSessionId.make("session-tablet");
const NOW = Date.parse("2026-01-01T00:30:00.000Z");

const insertSession = (
  sessionId: string,
  options: { readonly revokedAt?: string; readonly expiresAt?: string } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at, revoked_at)
      VALUES (${sessionId}, 'device', '[]', 'browser-session-cookie', '2026-01-01T00:00:00.000Z',
        ${options.expiresAt ?? "2026-01-01T01:00:00.000Z"}, ${options.revokedAt ?? null})
    `;
  });

const tokens = Effect.gen(function* () {
  const devices = yield* MobilePushDevices;
  return (yield* devices.listTokens).toSorted();
});

const testLayer = layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

describe("MobilePushDevices", () => {
  it.effect("creates its table outside the shared migration ledger", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Building again must not fail on the table the first build created.
      yield* Effect.scoped(Layer.build(layer));
      expect(
        yield* sql`SELECT name FROM sqlite_master WHERE name = 'l3_mobile_push_devices'`,
      ).toHaveLength(1);
      expect(
        yield* sql`SELECT * FROM effect_sql_migrations WHERE name = 'MobilePushDevices'`,
      ).toEqual([]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("registers, replaces a device's token, and unregisters it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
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
      expect(yield* tokens).toEqual(["ExponentPushToken[new]"]);

      yield* devices.unregister({ deviceId: "phone", sessionId: PHONE });
      expect(yield* tokens).toEqual([]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("skips revoked and expired sessions and keeps one row per token", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* insertSession(PHONE);
      yield* insertSession(TABLET, { revokedAt: "2026-01-01T00:10:00.000Z" });
      yield* insertSession("session-expired", { expiresAt: "2026-01-01T00:20:00.000Z" });
      const devices = yield* MobilePushDevices;
      yield* devices.register({
        deviceId: "tablet",
        pushToken: "ExponentPushToken[t]",
        sessionId: TABLET,
      });
      yield* devices.register({
        deviceId: "laptop",
        pushToken: "ExponentPushToken[e]",
        sessionId: AuthSessionId.make("session-expired"),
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
      expect(yield* tokens).toEqual(["ExponentPushToken[p]"]);

      // The phone's session runs out too.
      yield* TestClock.setTime(Date.parse("2026-01-01T01:00:00.000Z"));
      expect(yield* tokens).toEqual([]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("never lets one session replace or delete another session's device", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* insertSession(PHONE);
      yield* insertSession(TABLET);
      const devices = yield* MobilePushDevices;
      yield* devices.register({
        deviceId: "shared-id",
        pushToken: "ExponentPushToken[phone]",
        sessionId: PHONE,
      });
      yield* devices.register({
        deviceId: "shared-id",
        pushToken: "ExponentPushToken[tablet]",
        sessionId: TABLET,
      });
      expect(yield* tokens).toEqual(["ExponentPushToken[phone]", "ExponentPushToken[tablet]"]);

      yield* devices.unregister({ deviceId: "shared-id", sessionId: TABLET });
      expect(yield* tokens).toEqual(["ExponentPushToken[phone]"]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("caps each session's devices without evicting other sessions", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* insertSession(PHONE);
      yield* insertSession(TABLET);
      const devices = yield* MobilePushDevices;
      yield* devices.register({
        deviceId: "tablet",
        pushToken: "ExponentPushToken[tablet]",
        sessionId: TABLET,
      });
      for (let index = 0; index <= MAX_MOBILE_PUSH_DEVICES_PER_SESSION; index += 1) {
        yield* TestClock.adjust("1 second");
        yield* devices.register({
          deviceId: `device-${index}`,
          pushToken: `ExponentPushToken[${index}]`,
          sessionId: PHONE,
        });
      }
      const listed = yield* tokens;
      expect(listed).toHaveLength(MAX_MOBILE_PUSH_DEVICES_PER_SESSION + 1);
      expect(listed).toContain("ExponentPushToken[tablet]");
      expect(listed).not.toContain("ExponentPushToken[0]");
      expect(listed).toContain(`ExponentPushToken[${MAX_MOBILE_PUSH_DEVICES_PER_SESSION}]`);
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
