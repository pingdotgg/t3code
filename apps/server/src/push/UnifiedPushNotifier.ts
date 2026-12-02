import {
  type AuthSessionId,
  type ThreadId,
  UnifiedPushError,
  UnifiedPushPreferences,
  type UnifiedPushRegisterInput,
} from "@t3tools/contracts";
import {
  type RelayAgentActivityAggregateState,
  RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import { makeAggregateState } from "@t3tools/shared/agentActivityAggregate";
import {
  androidAgentActivityData,
  androidAlertForAggregate,
  androidAlertForState,
} from "@t3tools/shared/agentActivityAndroid";
import { isExpiredAgentActivityState } from "@t3tools/shared/agentActivityPayloads";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as SqlClient from "effect/sql/SqlClient";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { encryptWebPush } from "./webPushEncryption.ts";

/**
 * Pushes agent activity straight to Android phones through their UnifiedPush distributor, with
 * the same data map the relay sends over FCM. Each device's `auth` secret is kept in the secret
 * store; the table keeps the rest.
 */
export class UnifiedPushNotifier extends Context.Service<
  UnifiedPushNotifier,
  {
    readonly register: (
      input: UnifiedPushRegisterInput,
      session: EnvironmentAuth.AuthenticatedSession,
    ) => Effect.Effect<void, UnifiedPushError>;
    readonly unregister: (deviceId: string) => Effect.Effect<void, UnifiedPushError>;
    readonly hasRegistrations: Effect.Effect<boolean>;
    /** Never fails: a lost push must not fail the relay publish it rides along with. */
    readonly publish: (input: {
      readonly threadId: ThreadId;
      readonly state: RelayAgentActivityState | null;
    }) => Effect.Effect<void>;
    /** Completes when a first registration needs every active thread published again. */
    readonly takeRepublishRequest: Effect.Effect<void>;
  }
>()("t3/push/UnifiedPushNotifier") {}

interface Registration {
  readonly deviceId: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly preferences: UnifiedPushPreferences;
  readonly sessionId: AuthSessionId;
}

interface RegistrationRow {
  readonly device_id: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly preferences_json: string;
  readonly session_id: AuthSessionId;
}

const decodePreferences = Schema.decodeUnknownOption(Schema.fromJsonString(UnifiedPushPreferences));
const encodePreferences = Schema.encodeSync(Schema.fromJsonString(UnifiedPushPreferences));
const encodeAndroidData = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);
const encodeState = Schema.encodeSync(
  Schema.fromJsonString(Schema.NullOr(RelayAgentActivityState)),
);

const authSecretName = (deviceId: string) => `unified-push-auth-${deviceId}`;

const EMPTY_AGGREGATE: RelayAgentActivityAggregateState = {
  title: "T3 Code",
  subtitle: "",
  activeCount: 0,
  updatedAt: "1970-01-01T00:00:00.000Z",
  activities: [],
};

const storageError = (detail: string) => (cause: unknown) =>
  new UnifiedPushError({ detail, cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Not a numbered migration: fork ids collide with upstream's as upstream adds migrations.
  yield* sql`
    CREATE TABLE IF NOT EXISTS unified_push_registrations (
      device_id TEXT PRIMARY KEY,
      endpoint TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      preferences_json TEXT NOT NULL,
      session_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const sessions = yield* SessionStore.SessionStore;
  const httpClient = yield* HttpClient.HttpClient;
  const republishRequests = yield* Queue.dropping<void>(1);

  let registrations: Map<string, Registration> | undefined;
  const states = new Map<ThreadId, RelayAgentActivityState>();
  // Per device, what the phone was last sent: alerts compare against it. Lost on restart; Android
  // dedups a repeated `alert_id`.
  const baselines = new Map<string, RelayAgentActivityAggregateState | null>();

  const deleteRegistration = Effect.fn("UnifiedPushNotifier.deleteRegistration")(function* (
    deviceId: string,
  ) {
    yield* sql`DELETE FROM unified_push_registrations WHERE device_id = ${deviceId}`;
    yield* secrets.remove(authSecretName(deviceId));
    registrations?.delete(deviceId);
    baselines.delete(deviceId);
    if (registrations?.size === 0) states.clear();
  });

  const dropRegistration = (deviceId: string, reason: string) =>
    Effect.logInfo("dropping UnifiedPush registration", { deviceId, reason }).pipe(
      Effect.andThen(deleteRegistration(deviceId)),
      Effect.catchCause((cause) =>
        Effect.logWarning("UnifiedPush registration could not be dropped", {
          deviceId,
          cause: Cause.pretty(cause),
        }),
      ),
    );

  const readRegistrations = Effect.gen(function* () {
    const rows = yield* sql<RegistrationRow>`
      SELECT device_id, endpoint, p256dh, preferences_json, session_id
      FROM unified_push_registrations
    `;
    const loaded = new Map<string, Registration>();
    for (const row of rows) {
      const auth = yield* secrets.get(authSecretName(row.device_id));
      const preferences = decodePreferences(row.preferences_json);
      if (Option.isNone(auth) || Option.isNone(preferences)) {
        yield* dropRegistration(row.device_id, "unreadable");
        continue;
      }
      loaded.set(row.device_id, {
        deviceId: row.device_id,
        endpoint: row.endpoint,
        p256dh: row.p256dh,
        auth: new TextDecoder().decode(auth.value),
        preferences: preferences.value,
        sessionId: row.session_id,
      });
    }
    return loaded;
  });

  // Read on first use rather than at construction, so building the layer never touches storage.
  const loadRegistrations = Effect.suspend(() =>
    registrations !== undefined
      ? Effect.succeed(registrations)
      : readRegistrations.pipe(Effect.map((loaded) => (registrations ??= loaded))),
  );

  const send = Effect.fn("UnifiedPushNotifier.send")(function* (
    registration: Registration,
    input: {
      readonly aggregate: RelayAgentActivityAggregateState | null;
      readonly state: RelayAgentActivityState | null;
      readonly replay: boolean;
      readonly nowMs: number;
    },
  ) {
    const { preferences } = registration;
    const previous = baselines.get(registration.deviceId) ?? null;
    const alert =
      input.replay || input.state === null || !preferences.notificationsEnabled
        ? null
        : preferences.liveActivitiesEnabled && input.aggregate !== null
          ? androidAlertForAggregate({
              previousAggregate: previous ?? EMPTY_AGGREGATE,
              nextAggregate: input.aggregate,
              preferences,
              nowMs: input.nowMs,
            })
          : isExpiredAgentActivityState(input.state, input.nowMs)
            ? null
            : androidAlertForState(input.state, preferences, input.nowMs);
    const displayedAggregate = preferences.liveActivitiesEnabled ? input.aggregate : null;
    // Nothing to show, nothing to alert, and no card on the phone to clear.
    if (!displayedAggregate && !alert && previous === null && input.state !== null) return;
    const body = encryptWebPush({
      payload: new TextEncoder().encode(
        encodeAndroidData(
          androidAgentActivityData({ nowMs: input.nowMs, aggregate: displayedAggregate, alert }),
        ),
      ),
      p256dh: registration.p256dh,
      auth: registration.auth,
    });
    const response = yield* HttpClientRequest.post(registration.endpoint).pipe(
      HttpClientRequest.setHeaders({
        "content-encoding": "aes128gcm",
        ttl: "300",
        urgency: "high",
      }),
      HttpClientRequest.bodyUint8Array(body, "application/octet-stream"),
      httpClient.execute,
      Effect.timeout("10 seconds"),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    );
    if (response.status === 404 || response.status === 410) {
      yield* dropRegistration(registration.deviceId, `endpoint answered ${response.status}`);
      return;
    }
    if (response.status < 200 || response.status >= 300) {
      yield* Effect.logWarning("UnifiedPush endpoint rejected a push", {
        deviceId: registration.deviceId,
        status: response.status,
      });
      return;
    }
    baselines.set(registration.deviceId, displayedAggregate);
  });

  const sendSafely = (registration: Registration, input: Parameters<typeof send>[1]) =>
    send(registration, input).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("UnifiedPush delivery failed", {
          deviceId: registration.deviceId,
          cause: Cause.pretty(cause),
        }),
      ),
    );

  const currentAggregate = (nowMs: number) => {
    for (const [threadId, state] of states) {
      if (isExpiredAgentActivityState(state, nowMs)) states.delete(threadId);
    }
    return makeAggregateState({ activeStates: [...states.values()], terminalState: null, nowMs });
  };

  const register: UnifiedPushNotifier["Service"]["register"] = Effect.fn(
    "UnifiedPushNotifier.register",
  )(function* (input, session) {
    const loaded = yield* loadRegistrations.pipe(
      Effect.mapError(storageError("registrations could not be read")),
    );
    const wasEmpty = loaded.size === 0;
    const secretName = authSecretName(input.deviceId);
    yield* secrets
      .set(secretName, new TextEncoder().encode(input.auth))
      .pipe(Effect.mapError(storageError("the device key could not be saved")));
    const now = DateTime.formatIso(yield* DateTime.now);
    // A key no row names could never be removed.
    yield* sql`
      INSERT INTO unified_push_registrations (
        device_id, endpoint, p256dh, preferences_json, session_id, created_at, updated_at
      ) VALUES (
        ${input.deviceId}, ${input.endpoint}, ${input.p256dh},
        ${encodePreferences(input.preferences)}, ${session.sessionId}, ${now}, ${now}
      )
      ON CONFLICT (device_id) DO UPDATE SET
        endpoint = excluded.endpoint,
        p256dh = excluded.p256dh,
        preferences_json = excluded.preferences_json,
        session_id = excluded.session_id,
        updated_at = excluded.updated_at
    `.pipe(
      Effect.mapError(storageError("the registration could not be saved")),
      Effect.onError(() => secrets.remove(secretName).pipe(Effect.ignore)),
    );
    const registration: Registration = { ...input, sessionId: session.sessionId };
    loaded.set(input.deviceId, registration);
    if (wasEmpty) {
      yield* Queue.offer(republishRequests, undefined);
      return;
    }
    // A later device is brought up to date without alerting for what is already on screen.
    const nowMs = (yield* DateTime.now).epochMilliseconds;
    yield* sendSafely(registration, {
      aggregate: currentAggregate(nowMs),
      state: null,
      replay: true,
      nowMs,
    });
  });

  const unregister: UnifiedPushNotifier["Service"]["unregister"] = Effect.fn(
    "UnifiedPushNotifier.unregister",
  )(function* (deviceId) {
    yield* loadRegistrations.pipe(
      Effect.andThen(deleteRegistration(deviceId)),
      Effect.mapError(storageError("the registration could not be removed")),
    );
  });

  const hasRegistrations = loadRegistrations.pipe(
    Effect.map((loaded) => loaded.size > 0),
    Effect.catchCause((cause) =>
      Effect.logWarning("UnifiedPush registrations could not be read", {
        cause: Cause.pretty(cause),
      }).pipe(Effect.as(false)),
    ),
  );

  const publish: UnifiedPushNotifier["Service"]["publish"] = Effect.fn(
    "UnifiedPushNotifier.publish",
  )(
    function* (input) {
      const loaded = yield* loadRegistrations;
      if (loaded.size === 0) return;
      const previous = states.get(input.threadId) ?? null;
      // Relay retries repeat a publish; the phone already has this one.
      if (encodeState(previous) === encodeState(input.state)) return;
      if (input.state === null) {
        states.delete(input.threadId);
      } else {
        states.set(input.threadId, input.state);
      }
      const liveSessions = new Set(
        (yield* sessions.listActive()).map((session) => session.sessionId),
      );
      for (const registration of loaded.values()) {
        if (!liveSessions.has(registration.sessionId)) {
          yield* dropRegistration(registration.deviceId, "session no longer live");
        }
      }
      const nowMs = (yield* DateTime.now).epochMilliseconds;
      const aggregate = currentAggregate(nowMs);
      yield* Effect.forEach(
        [...loaded.values()],
        (registration) =>
          sendSafely(registration, { aggregate, state: input.state, replay: false, nowMs }),
        { concurrency: "unbounded", discard: true },
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("UnifiedPush publish failed", { cause: Cause.pretty(cause) }),
    ),
  );

  return UnifiedPushNotifier.of({
    register,
    unregister,
    hasRegistrations,
    publish,
    takeRepublishRequest: Queue.take(republishRequests),
  });
});

export const layer = Layer.effect(UnifiedPushNotifier, make);
