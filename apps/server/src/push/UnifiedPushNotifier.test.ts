// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's crypto modules have no ECDH, HKDF or AES-GCM to play the phone.
import * as NodeCrypto from "node:crypto";

import { assert, describe, it } from "@effect/vitest";
import {
  type AuthClientSession,
  AuthSessionId,
  EnvironmentId,
  ThreadId,
  type UnifiedPushRegisterInput,
} from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as UnifiedPushNotifier from "./UnifiedPushNotifier.ts";

const preferences = {
  liveActivitiesEnabled: true,
  notificationsEnabled: true,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
};

const running: RelayAgentActivityState = {
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  projectTitle: "Project",
  threadTitle: "Fix notifications",
  modelTitle: "Codex",
  headline: "Working",
  phase: "running",
  updatedAt: "1970-01-01T00:00:00.000Z",
  deepLink: "/threads/env/thread",
};

/** A phone: its Web Push key pair and auth secret, and the decryption its connector does. */
function makePhone(deviceId: string, sessionId: string) {
  const keys = NodeCrypto.createECDH("prime256v1");
  keys.generateKeys();
  const auth = NodeCrypto.randomBytes(16);
  const registration: UnifiedPushRegisterInput = {
    deviceId,
    endpoint: `https://ntfy.example.test/${deviceId}`,
    p256dh: keys.getPublicKey().toString("base64url"),
    auth: auth.toString("base64url"),
    preferences,
  };
  const session = {
    sessionId: AuthSessionId.make(sessionId),
    subject: "phone",
    method: "dpop-access-token" as const,
    scopes: [],
  };
  const decrypt = (body: Uint8Array): Record<string, string> => {
    const message = Buffer.from(body);
    const salt = message.subarray(0, 16);
    const senderPublicKey = message.subarray(21, 21 + message[20]!);
    const ciphertext = message.subarray(21 + message[20]!);
    const ikm = Buffer.from(
      NodeCrypto.hkdfSync(
        "sha256",
        keys.computeSecret(senderPublicKey),
        auth,
        Buffer.concat([Buffer.from("WebPush: info\0"), keys.getPublicKey(), senderPublicKey]),
        32,
      ),
    );
    const decipher = NodeCrypto.createDecipheriv(
      "aes-128-gcm",
      Buffer.from(NodeCrypto.hkdfSync("sha256", ikm, salt, "Content-Encoding: aes128gcm\0", 16)),
      Buffer.from(NodeCrypto.hkdfSync("sha256", ikm, salt, "Content-Encoding: nonce\0", 12)),
    );
    decipher.setAuthTag(ciphertext.subarray(-16));
    const plaintext = Buffer.concat([
      decipher.update(ciphertext.subarray(0, -16)),
      decipher.final(),
    ]);
    assert.equal(plaintext.at(-1), 2);
    return JSON.parse(plaintext.subarray(0, -1).toString("utf8"));
  };
  return { registration, session, decrypt };
}

function makeHarness() {
  const secrets = new Map<string, Uint8Array>();
  const liveSessions = new Set(["session-a", "session-b"]);
  const respond = { status: 201 };
  const requests: Array<{
    readonly url: string;
    readonly headers: Headers;
    readonly body: Uint8Array;
  }> = [];
  const fetch: typeof globalThis.fetch = Object.assign(
    (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ) => {
      requests.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: new Uint8Array(init?.body as Uint8Array),
      });
      return Promise.resolve(new Response(null, { status: respond.status }));
    },
    { preconnect: () => {} },
  );
  const layer = UnifiedPushNotifier.layer.pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(
      Layer.mock(ServerSecretStore.ServerSecretStore)({
        get: (name) => Effect.sync(() => Option.fromUndefinedOr(secrets.get(name))),
        set: (name, value) => Effect.sync(() => void secrets.set(name, value)),
        remove: (name) => Effect.sync(() => void secrets.delete(name)),
      }),
    ),
    Layer.provide(
      Layer.mock(SessionStore.SessionStore)({
        cookieName: "t3_session",
        legacyCookieName: undefined,
        listActive: () =>
          Effect.sync(() =>
            [...liveSessions].map(
              (sessionId) => ({ sessionId: AuthSessionId.make(sessionId) }) as AuthClientSession,
            ),
          ),
      }),
    ),
    Layer.provide(FetchHttpClient.layer),
  );
  const run = <A, E>(
    effect: Effect.Effect<A, E, UnifiedPushNotifier.UnifiedPushNotifier | SqlClient.SqlClient>,
  ) => effect.pipe(Effect.provide(layer), Effect.provideService(FetchHttpClient.Fetch, fetch));
  return { secrets, liveSessions, respond, requests, run };
}

describe("UnifiedPushNotifier", () => {
  it.effect("alerts on an attention transition, but not on a later phone's replay", () => {
    const h = makeHarness();
    const first = makePhone("phone-a", "session-a");
    const second = makePhone("phone-b", "session-b");
    return h.run(
      Effect.gen(function* () {
        const notifier = yield* UnifiedPushNotifier.UnifiedPushNotifier;
        yield* notifier.register(first.registration, first.session);
        // The first phone asks the pipeline to publish everything again.
        yield* notifier.takeRepublishRequest;
        assert.equal(h.requests.length, 0);

        yield* notifier.publish({ threadId: running.threadId, state: running });
        assert.equal(h.requests.length, 1);
        assert.equal(h.requests[0]?.url, first.registration.endpoint);
        assert.equal(h.requests[0]?.headers.get("content-encoding"), "aes128gcm");
        const card = first.decrypt(h.requests[0]!.body);
        assert.include(card, { t3_kind: "agent_activity", active: "true" });
        assert.isUndefined(card.alert_id);

        const waiting = { ...running, phase: "waiting_for_approval" as const };
        yield* notifier.publish({ threadId: running.threadId, state: waiting });
        const alert = first.decrypt(h.requests[1]!.body);
        assert.include(alert, {
          alert_title: "Fix notifications",
          alert_body: "Approval: Project",
        });
        assert.match(alert.alert_id!, /^[0-9a-f]{64}$/);

        // A relay retry repeats the same state; the phone already has it.
        yield* notifier.publish({ threadId: running.threadId, state: waiting });
        assert.equal(h.requests.length, 2);

        yield* notifier.register(second.registration, second.session);
        assert.equal(h.requests.length, 3);
        assert.equal(h.requests[2]?.url, second.registration.endpoint);
        const replay = second.decrypt(h.requests[2]!.body);
        assert.include(replay, { active: "true", activity_phase: "waiting_for_approval" });
        assert.isUndefined(replay.alert_id);
      }),
    );
  });

  it.effect("deletes a registration whose endpoint is gone", () => {
    const h = makeHarness();
    const phone = makePhone("phone-a", "session-a");
    return h.run(
      Effect.gen(function* () {
        const notifier = yield* UnifiedPushNotifier.UnifiedPushNotifier;
        const sql = yield* SqlClient.SqlClient;
        yield* notifier.register(phone.registration, phone.session);
        assert.isTrue(h.secrets.has("unified-push-auth-phone-a"));
        h.respond.status = 410;
        yield* notifier.publish({ threadId: running.threadId, state: running });
        assert.equal(h.requests.length, 1);
        assert.isFalse(yield* notifier.hasRegistrations);
        assert.isFalse(h.secrets.has("unified-push-auth-phone-a"));
        assert.deepStrictEqual(yield* sql`SELECT device_id FROM unified_push_registrations`, []);
      }),
    );
  });

  it.effect("drops a registration whose session is no longer live without pushing", () => {
    const h = makeHarness();
    const phone = makePhone("phone-a", "session-a");
    return h.run(
      Effect.gen(function* () {
        const notifier = yield* UnifiedPushNotifier.UnifiedPushNotifier;
        yield* notifier.register(phone.registration, phone.session);
        h.liveSessions.delete("session-a");
        yield* notifier.publish({ threadId: running.threadId, state: running });
        assert.equal(h.requests.length, 0);
        assert.isFalse(yield* notifier.hasRegistrations);
        assert.isFalse(h.secrets.has("unified-push-auth-phone-a"));
      }),
    );
  });
});
