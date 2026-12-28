import { RelayAgentActivityState } from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  MAX_AGENT_ACTIVITY_ROW_TTL_MS,
  PROOF_WINDOW_SECONDS,
  TERMINAL_AGENT_ACTIVITY_ROW_RETENTION_MINUTES,
} from "../agentActivity/agentActivityPayloads.ts";
import type { AccountCopy, ActivityState, DeviceCopy, LinkCopy } from "./accountCopy.ts";

const decodeState = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.NullOr(RelayAgentActivityState)),
);
const encodeState = Schema.encodeSync(
  Schema.fromJsonString(Schema.NullOr(RelayAgentActivityState)),
);
const StringArrayJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeStrings = Schema.decodeUnknownSync(StringArrayJson);
const encodeStrings = Schema.encodeSync(StringArrayJson);
const CredentialsJson = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ id: Schema.String, hash: Schema.String })),
);
const decodeCredentials = Schema.decodeUnknownSync(CredentialsJson);
const encodeCredentials = Schema.encodeSync(CredentialsJson);

// Longer than a start copy can be under way.
const DEVICE_CHANGE_KEPT_MS = 10 * 60_000;

// Written and read only by this object, in one shape.
const encodeDevice = (device: DeviceCopy) => JSON.stringify(device);
const decodeDevice = (json: string) => JSON.parse(json) as DeviceCopy;

export const migrate = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS account (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      generation INTEGER NOT NULL,
      mode TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS links (
      environment_id TEXT PRIMARY KEY,
      environment_public_key TEXT NOT NULL,
      notifications_enabled INTEGER NOT NULL,
      live_activities_enabled INTEGER NOT NULL,
      credentials TEXT NOT NULL,
      left_other_account_at TEXT
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS devices (
      device_id TEXT PRIMARY KEY,
      device TEXT NOT NULL
    ) WITHOUT ROWID
  `;
  // What phones told this object while it wasn't the sender yet. A start copy read before that
  // doesn't know about it. `device` is null for a phone that signed out.
  yield* sql`
    CREATE TABLE IF NOT EXISTS device_changes (
      device_id TEXT PRIMARY KEY,
      device TEXT,
      changed_at INTEGER NOT NULL
    ) WITHOUT ROWID
  `;
  // No secondary indexes: each one is billed as another row on every publish.
  yield* sql`
    CREATE TABLE IF NOT EXISTS threads (
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      environment_public_key TEXT NOT NULL,
      state TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      proof_window_start INTEGER NOT NULL,
      proof_jtis TEXT NOT NULL,
      previous_proof_jtis TEXT NOT NULL,
      PRIMARY KEY (environment_id, environment_public_key, thread_id)
    ) WITHOUT ROWID
  `;
});

export interface Account {
  /** 0 until the first copy arrives. */
  readonly generation: number;
  readonly mode: AccountCopy["mode"];
}

export const account = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<Account>`SELECT generation, mode FROM account`;
  return rows[0] ?? ({ generation: 0, mode: "shadow" } satisfies Account);
});

/** Stores a device as it is registered now. */
export const putDevice = Effect.fn("ActivityAccountStore.putDevice")(function* (
  device: DeviceCopy,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT OR REPLACE INTO devices ${sql.insert({
      device_id: device.device_id,
      device: encodeDevice(device),
    })}
  `;
});

/** Forgets a token that died or ended, unless the device registered another one meanwhile. */
export const dropToken = Effect.fn("ActivityAccountStore.dropToken")(function* (input: {
  readonly deviceId: string;
  readonly kind: "push" | "activity";
  readonly sentTo: string | null;
}) {
  const current = (yield* devices).find((device) => device.device_id === input.deviceId);
  if (current === undefined) return;
  if (input.kind === "activity" && current.activity_push_token === input.sentTo) {
    yield* putDevice({ ...current, activity_push_token: null, remote_started_at: null });
  }
  if (input.kind === "push" && current.push_token === input.sentTo) {
    yield* putDevice({ ...current, push_token: null });
  }
});

export const removeDevice = Effect.fn("ActivityAccountStore.removeDevice")(function* (
  deviceId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM devices WHERE device_id = ${deviceId}`;
});

export interface DeviceChange {
  readonly deviceId: string;
  readonly device: DeviceCopy | null;
  readonly changedAt: number;
}

export const recordDeviceChange = Effect.fn("ActivityAccountStore.recordDeviceChange")(function* (
  change: DeviceChange,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT OR REPLACE INTO device_changes ${sql.insert({
      device_id: change.deviceId,
      device: change.device === null ? null : encodeDevice(change.device),
      changed_at: change.changedAt,
    })}
  `;
});

export const deviceChanges = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly device_id: string;
    readonly device: string | null;
    readonly changed_at: number;
  }>`SELECT * FROM device_changes ORDER BY device_id`;
  return rows.map((row): DeviceChange => ({
    deviceId: row.device_id,
    device: row.device === null ? null : decodeDevice(row.device),
    changedAt: row.changed_at,
  }));
});

/** Copied devices, with every change that Postgres didn't have yet when it was read. */
export const withDeviceChanges = (
  copied: ReadonlyArray<DeviceCopy>,
  changes: ReadonlyArray<DeviceChange>,
) => {
  const merged = new Map(copied.map((device) => [device.device_id, device]));
  for (const { deviceId, device, changedAt } of changes) {
    const known = merged.get(deviceId);
    if (known !== undefined && Date.parse(known.registered_at) > changedAt) continue;
    if (device === null) {
      merged.delete(deviceId);
      continue;
    }
    // Postgres knows best what the card last showed.
    const isSameCard = known?.activity_push_token === device.activity_push_token;
    merged.set(deviceId, {
      ...device,
      last_aggregate_json: isSameCard ? known.last_aggregate_json : null,
      last_live_activity_delivery_at: isSameCard ? known.last_live_activity_delivery_at : null,
    });
  }
  return [...merged.values()];
};

/** Applies a copy if it is newer. Returns whether it was. */
export const applyCopy = Effect.fn("ActivityAccountStore.applyCopy")(function* (copy: AccountCopy) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const newer = yield* sql`
        INSERT INTO account (id, generation, mode) VALUES (1, ${copy.generation}, ${copy.mode})
        ON CONFLICT (id) DO UPDATE SET generation = excluded.generation, mode = excluded.mode
          WHERE excluded.generation > account.generation
        RETURNING generation
      `;
      if (newer.length === 0) return false;
      yield* sql`DELETE FROM links`;
      for (const link of copy.links) {
        yield* sql`
          INSERT INTO links ${sql.insert({
            environment_id: link.environmentId,
            environment_public_key: link.environmentPublicKey,
            notifications_enabled: link.notificationsEnabled ? 1 : 0,
            live_activities_enabled: link.liveActivitiesEnabled ? 1 : 0,
            credentials: encodeCredentials(link.credentials),
            left_other_account_at: link.leftOtherAccountAt,
          })}
        `;
      }
      if (copy.mode === "deleted") {
        yield* sql`DELETE FROM threads`;
        yield* sql`DELETE FROM devices`;
        yield* sql`DELETE FROM device_changes`;
        return true;
      }
      // A machine that left the account takes its content along. The proof ids stay until they
      // expire, so relinking the machine can't replay an old state.
      yield* sql`
        UPDATE threads SET state = 'null'
        WHERE state <> 'null' AND NOT EXISTS (
          SELECT 1 FROM links
          WHERE links.environment_id = threads.environment_id
            AND links.environment_public_key = threads.environment_public_key
        )
      `;
      if (copy.state === null) return true;
      // The shadow can miss the end of a thread. Postgres may have deleted it since, and then the
      // copy doesn't name it.
      if (copy.mode === "active") yield* sql`DELETE FROM threads WHERE state <> 'null'`;
      for (const thread of copy.state.threads) {
        const row = sql.insert({
          environment_id: thread.environmentId,
          environment_public_key: thread.environmentPublicKey,
          thread_id: thread.threadId,
          state: thread.state,
          updated_at: thread.updatedAt,
          proof_window_start: thread.proofWindowStart,
          proof_jtis: encodeStrings(thread.proofJtis),
          previous_proof_jtis: encodeStrings(thread.previousProofJtis),
        });
        // In shadow, a thread this object already has is usually at least as new. It is older when
        // nobody was to be told about its last publish, or when its machine left and came back.
        yield* copy.mode === "shadow"
          ? sql`
              INSERT INTO threads ${row}
              ON CONFLICT DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at,
                  proof_window_start = excluded.proof_window_start,
                  proof_jtis = excluded.proof_jtis,
                  previous_proof_jtis = excluded.previous_proof_jtis
                WHERE excluded.updated_at > threads.updated_at
                  OR (excluded.updated_at = threads.updated_at AND threads.state = 'null')
            `
          : sql`INSERT OR REPLACE INTO threads ${row}`;
      }
      yield* sql`DELETE FROM devices`;
      yield* Effect.forEach(copy.state.devices, putDevice, { discard: true });
      const settled = (yield* Clock.currentTimeMillis) - DEVICE_CHANGE_KEPT_MS;
      yield* copy.mode === "active"
        ? sql`DELETE FROM device_changes`
        : sql`DELETE FROM device_changes WHERE changed_at < ${settled}`;
      return true;
    }),
  );
});

/**
 * Everything Postgres needs to send for this account again. Without the machines that left: their
 * threads and proofs belong to another account by now.
 */
export const exportState = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* sql<{
    readonly environment_id: string;
    readonly environment_public_key: string;
    readonly thread_id: string;
    readonly state: string;
    readonly updated_at: string;
    readonly proof_window_start: number;
    readonly proof_jtis: string;
    readonly previous_proof_jtis: string;
  }>`
    SELECT threads.* FROM threads
    JOIN links ON links.environment_id = threads.environment_id
      AND links.environment_public_key = threads.environment_public_key
  `;
  return {
    devices: yield* devices,
    threads: threads.map((row) => ({
      environmentId: row.environment_id,
      environmentPublicKey: row.environment_public_key,
      threadId: row.thread_id,
      state: row.state,
      updatedAt: row.updated_at,
      proofWindowStart: row.proof_window_start,
      proofJtis: decodeStrings(row.proof_jtis),
      previousProofJtis: decodeStrings(row.previous_proof_jtis),
    })),
  } satisfies ActivityState;
});

export const links = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly environment_id: string;
    readonly environment_public_key: string;
    readonly notifications_enabled: number;
    readonly live_activities_enabled: number;
    readonly credentials: string;
    readonly left_other_account_at: string | null;
  }>`SELECT * FROM links`;
  return rows.map((row): LinkCopy => ({
    environmentId: row.environment_id,
    environmentPublicKey: row.environment_public_key,
    notificationsEnabled: row.notifications_enabled === 1,
    liveActivitiesEnabled: row.live_activities_enabled === 1,
    credentials: decodeCredentials(row.credentials),
    leftOtherAccountAt: row.left_other_account_at,
  }));
});

/**
 * Stores a published state, or a tombstone for `null`, and returns the state it replaced. Null when
 * the proof was already applied to the thread, in which case nothing is written. Even a state that changes nothing records its
 * proof, or that proof could bring the state back after the thread has moved on.
 */
export const writeThread = Effect.fn("ActivityAccountStore.writeThread")(function* (input: {
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly threadId: string;
  readonly state: RelayAgentActivityState | null;
  readonly proofJti: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const nowSeconds = Math.floor(now / 1_000);
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const [row] = yield* sql<{
        readonly state: string;
        readonly proof_window_start: number;
        readonly proof_jtis: string;
        readonly previous_proof_jtis: string;
      }>`
        SELECT state, proof_window_start, proof_jtis, previous_proof_jtis FROM threads
        WHERE environment_id = ${input.environmentId}
          AND environment_public_key = ${input.environmentPublicKey}
          AND thread_id = ${input.threadId}
      `;
      const jtis = row ? decodeStrings(row.proof_jtis) : [];
      const previousJtis = row ? decodeStrings(row.previous_proof_jtis) : [];
      if (jtis.includes(input.proofJti) || previousJtis.includes(input.proofJti)) return null;
      const inWindow =
        row !== undefined && row.proof_window_start > nowSeconds - PROOF_WINDOW_SECONDS;
      yield* sql`
        INSERT OR REPLACE INTO threads ${sql.insert({
          environment_id: input.environmentId,
          thread_id: input.threadId,
          environment_public_key: input.environmentPublicKey,
          state: encodeState(input.state),
          updated_at: input.state?.updatedAt ?? DateTime.formatIso(DateTime.makeUnsafe(now)),
          proof_window_start: inWindow ? row.proof_window_start : nowSeconds,
          proof_jtis: encodeStrings(inWindow ? [...jtis, input.proofJti] : [input.proofJti]),
          previous_proof_jtis: encodeStrings(inWindow ? previousJtis : jtis),
        })}
      `;
      return { previous: row ? Option.getOrNull(decodeState(row.state)) : null };
    }),
  );
});

/** Every thread state of the account's machines, whatever a card may show. */
export const threadStates = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly state: string }>`
    SELECT threads.state FROM threads
    JOIN links ON links.environment_id = threads.environment_id
      AND links.environment_public_key = threads.environment_public_key
    WHERE threads.state <> 'null'
  `;
  return rows.flatMap((row) =>
    Option.toArray(Option.flatMap(decodeState(row.state), Option.fromNullishOr)),
  );
});

/** The states a Live Activity card may show, newest first. */
export const cardStates = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly state: string }>`
    SELECT threads.state FROM threads
    JOIN links ON links.environment_id = threads.environment_id
      AND links.environment_public_key = threads.environment_public_key
    WHERE links.live_activities_enabled = 1
    ORDER BY threads.updated_at DESC
  `;
  return rows.flatMap((row) =>
    Option.match(decodeState(row.state), {
      onNone: () => [],
      onSome: (state) => (state === null ? [] : [state]),
    }),
  );
});

export const devices = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly device: string }>`SELECT device FROM devices`;
  return rows.map((row) => decodeDevice(row.device));
});

/**
 * Deletes finished threads after a short grace, and threads old enough that no card shows them.
 * Returns whether any are left. `updated_at` is the state's own time, so a thread published just
 * now can already look old. It stays until every proof it remembers has expired.
 */
export const pruneThreads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* DateTime.now;
  const terminalCutoff = DateTime.subtract(now, {
    minutes: TERMINAL_AGENT_ACTIVITY_ROW_RETENTION_MINUTES,
  });
  const expiredBefore = DateTime.subtract(now, { milliseconds: MAX_AGENT_ACTIVITY_ROW_TTL_MS });
  yield* sql`
    DELETE FROM threads
    WHERE proof_window_start < ${Math.floor(terminalCutoff.epochMilliseconds / 1_000)}
      AND (
        updated_at < ${DateTime.formatIso(expiredBefore)}
        OR (
          updated_at < ${DateTime.formatIso(terminalCutoff)}
          AND (state = 'null' OR json_extract(state, '$.phase') IN ('completed', 'failed'))
        )
      )
  `;
  const left = yield* sql`SELECT 1 FROM threads LIMIT 1`;
  return left.length > 0;
});
