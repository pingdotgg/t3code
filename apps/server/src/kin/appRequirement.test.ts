import { assert, it } from "@effect/vitest";
import {
  AuthKinChatScope,
  AuthSessionId,
  AuthStandardClientScopes,
  type EnvironmentAuthorizationError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import {
  gateFor,
  gateKinFile,
  loadAppRequirement,
  recordClientBuild,
  TOO_OLD,
  type KinAppClient,
  type KinAppConnection,
} from "./appRequirement.ts";
import { pairSession } from "./auth/ProofKeySessions.testkit.ts";
import { KinIdentity } from "./chat/KinIdentity.ts";
import * as Chat from "./chat/layer.ts";
import * as Kin from "./layer.ts";
import { kinHostDependencies } from "./lead/layer.testkit.ts";
import { makeKinHandlers } from "./rpcHandlers.ts";

const links = {
  ios: "https://testflight.example.com/join/invented",
  android: "https://downloads.example.com/kin.apk",
};
const atMinimum = (minimumLevel: number | null, client: KinAppClient): KinAppConnection => ({
  client,
  requirement: { minimumLevel, ...links },
});

it("gates only a phone below the minimum, and nothing without one", () => {
  for (const [minimum, client, gate] of [
    [null, { surface: "mobile" }, "open"],
    [null, { surface: "mobile", kinLevel: 1 }, "open"],
    [3, { surface: "mobile", kinLevel: 3 }, "open"],
    [3, { surface: "mobile", kinLevel: 4 }, "open"],
    [3, { surface: "mobile", kinLevel: 2 }, "tooOld"],
    [3, { surface: "mobile" }, "tooOld"],
    [3, { surface: "web" }, "open"],
    [3, { surface: "desktop" }, "open"],
    [3, {}, "open"],
  ] as const) {
    assert.strictEqual(
      gateFor(atMinimum(minimum, client)),
      gate,
      JSON.stringify([minimum, client]),
    );
  }
  assert.strictEqual(gateFor(undefined), "open");
});

it.effect("a gated phone gets no new URL for a Kin file, and other files are not Kin's", () =>
  Effect.gen(function* () {
    const kinFile = "kin-chat-0b7c4f2e-91d3-4a8b-b6f0-2c5e8d1a7f34-jpg";
    const gated = atMinimum(3, { surface: "mobile", kinLevel: 2 });
    for (const [connection, attachmentId, refused] of [
      [gated, kinFile, true],
      // Found by the same file name on a case-insensitive disk.
      [gated, `./${kinFile.toUpperCase()}`, true],
      [gated, "thread-1f6a-0b7c4f2e-91d3-4a8b-b6f0-2c5e8d1a7f34-png", false],
      [atMinimum(3, { surface: "mobile", kinLevel: 3 }), kinFile, false],
      [atMinimum(3, { surface: "web" }), kinFile, false],
      [undefined, kinFile, false],
    ] as const) {
      const exit = yield* Effect.exit(
        gateKinFile(connection, { _tag: "attachment", attachmentId }),
      );
      const label = JSON.stringify([connection?.client ?? null, attachmentId]);
      if (!refused) {
        assert.isTrue(Exit.isSuccess(exit), label);
        continue;
      }
      assert.isTrue(Exit.isFailure(exit), label);
      const refusal = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
      assert.deepInclude(refusal, { _tag: "EnvironmentAuthorizationError", message: TOO_OLD });
    }
  }),
);

const session = {
  sessionId: AuthSessionId.make("phone-session"),
  subject: "browser",
  method: "browser-session-cookie" as const,
  scopes: AuthStandardClientScopes,
};
const kin = Kin.layer.pipe(
  Layer.provideMerge(kinHostDependencies),
  Layer.provideMerge(Chat.layer),
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_ENABLED: true }))),
  Layer.provideMerge(Sqlite.layerMemory),
);
// The gate refuses before a payload is decoded, so the refused calls need none.
const call = (handlers: object, tag: string) =>
  Reflect.apply(Reflect.get(handlers, tag) as (payload: unknown) => unknown, undefined, [{}]);

it.effect("a gated phone is refused everything but finding its host and the requirement", () =>
  Effect.gen(function* () {
    yield* pairSession(session.sessionId);
    const handlers = yield* makeKinHandlers(
      session,
      undefined,
      atMinimum(3, { surface: "mobile", os: "iOS", kinLevel: 2 }),
    );
    const subscribed = yield* Stream.runDrain(
      call(handlers, "kin.chats.subscribe") as Stream.Stream<never, EnvironmentAuthorizationError>,
    ).pipe(Effect.flip);
    const acted = yield* (
      call(handlers, "kin.widgets.act") as Effect.Effect<never, EnvironmentAuthorizationError>
    ).pipe(Effect.flip);
    for (const refusal of [subscribed, acted]) {
      assert.deepStrictEqual(
        [refusal._tag, refusal.message],
        ["EnvironmentAuthorizationError", TOO_OLD],
      );
    }
    assert.strictEqual(
      TOO_OLD,
      "This Avalon Flow app is too old for this company's Avalon Flow. Update the Avalon Flow app, then open it again.",
    );
    const orgs = yield* call(handlers, "kin.orgs.list") as Effect.Effect<{ me: Array<unknown> }>;
    assert.lengthOf(orgs.me, 1);
    const requirement = yield* call(handlers, "kin.app.requirement") as Effect.Effect<{
      minimumLevel: number | null;
      link: string | null;
      hostVersion: string;
    }>;
    assert.deepInclude(requirement, { minimumLevel: 3, link: links.ios });
    assert.isNotEmpty(requirement.hostVersion);
  }).pipe(Effect.provide(kin)),
);

it.effect("an invalid minimum gates nothing and logs once", () =>
  Effect.gen(function* () {
    const logs: Array<unknown> = [];
    const requirement = yield* loadAppRequirement().pipe(
      Effect.provide(
        Layer.merge(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              KIN_MIN_PHONE_LEVEL: "three",
              KIN_PHONE_UPDATE_LINK_IOS: links.ios,
            }),
          ),
          Logger.layer([Logger.make((entry) => void logs.push(entry.message))]),
        ),
      ),
    );
    assert.deepStrictEqual(requirement, { minimumLevel: null, ios: links.ios, android: null });
    assert.lengthOf(logs, 1);
    assert.include(JSON.stringify(logs), "KIN_MIN_PHONE_LEVEL");
    assert.strictEqual(gateFor({ client: { surface: "mobile" }, requirement }), "open");
  }),
);

const builds = (handlers: object) =>
  call(handlers, "kin.app.builds") as Effect.Effect<{
    minimumLevel: number | null;
    phones: Array<{ person: string | null; level: number | null; below: boolean }>;
  }>;

it.effect("the owner sees each phone in use, its person, level and whether it is below", () =>
  Effect.gen(function* () {
    yield* pairSession(session.sessionId);
    const sql = yield* SqlClient.SqlClient;
    const services = Option.getOrThrow((yield* Kin.KinServer).services);
    const { orgId } = Context.get(services, KinIdentity).owner;
    yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access)
      VALUES ('meera', ${orgId}, 'meera', 'Meera', '2026-11-15T00:00:00.000Z', 'member')`;
    yield* sql`INSERT INTO kin_session_bindings (session_id, org_id, person_id, bound_at)
      VALUES ('meera-phone', ${orgId}, 'meera', 0)`;
    const member = (sessionId: string) => ({
      ...session,
      sessionId: AuthSessionId.make(sessionId),
      subject: "kin-member",
      scopes: [AuthKinChatScope],
    });
    for (const [connected, surface, clientOs, kinLevel, at] of [
      [member("meera-phone"), "mobile", "Android", 2, 2_000],
      [member("unbound-phone"), "mobile", "iOS", undefined, 1_000],
      [member("meera-web"), "web", "macOS", undefined, 3_000],
    ] as const) {
      yield* TestClock.setTime(at);
      yield* recordClientBuild(connected, {
        surface,
        appVersion: "1.4.0",
        clientOs,
        ...(kinLevel === undefined ? {} : { kinLevel }),
      });
    }
    const handlers = yield* makeKinHandlers(
      session,
      undefined,
      atMinimum(2, { surface: "web", kinLevel: 1 }),
    );
    assert.deepStrictEqual(yield* call(handlers, "kin.app.builds") as Effect.Effect<unknown>, {
      minimumLevel: 2,
      links: { ios: true, android: true },
      phones: [
        {
          person: "Meera",
          os: "Android",
          version: "1.4.0",
          level: 2,
          lastSeenAt: "1970-01-01T00:00:02.000Z",
          below: false,
        },
        {
          person: null,
          os: "iOS",
          version: "1.4.0",
          level: null,
          lastSeenAt: "1970-01-01T00:00:01.000Z",
          below: true,
        },
      ],
    });
  }).pipe(Effect.provide(kin)),
);

it.effect("the owner's own phone, paired the standard way, is listed under the owner", () =>
  Effect.gen(function* () {
    yield* pairSession(session.sessionId);
    const services = Option.getOrThrow((yield* Kin.KinServer).services);
    const owner = Context.get(services, KinIdentity).owner;
    const sql = yield* SqlClient.SqlClient;
    const [name] = yield* sql<{ display_name: string }>`SELECT display_name FROM kin_people
      WHERE org_id = ${owner.orgId} AND person_id = ${owner.personId}`;
    // The socket's step for an ordinary standard pairing: no `kin:chat` among its scopes.
    yield* recordClientBuild(session, {
      surface: "mobile",
      appVersion: "1.4.0",
      clientOs: "iOS",
      kinLevel: 1,
    });
    const handlers = yield* makeKinHandlers(
      session,
      undefined,
      atMinimum(null, { surface: "web" }),
    );
    // Before raising the minimum to 2, the owner must see their own level-1 phone.
    assert.deepStrictEqual(
      (yield* builds(handlers)).phones.map(({ person, level }) => ({ person, level })),
      [{ person: name?.display_name ?? "(no owner name)", level: 1 }],
    );
  }).pipe(Effect.provide(kin)),
);
