import {
  type RelayAgentActivityAggregateState,
  RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  aggregateExpiresAt,
  makeAggregateState,
  statusForPhase,
} from "../agentActivity/agentActivityAggregate.ts";
import {
  alertForActivityRows,
  isAttentionPhase,
  rowPhasesChanged,
  shouldAlertForActivity,
} from "../agentActivity/agentActivityAlerts.ts";
import { isExpiredAgentActivityState } from "../agentActivity/agentActivityPayloads.ts";
import {
  FRESHLY_ARMED_GRACE_MS,
  MIN_LIVE_ACTIVITY_UPDATE_INTERVAL_MS,
  parseAggregate,
  parsePreferences,
} from "../agentActivity/deliveryDecisions.ts";
import type { ActivityState, DeviceCopy } from "./accountCopy.ts";
import * as ActivityAccountStore from "./ActivityAccountStore.ts";

// A send that reports nothing for this long was interrupted. Longer than every provider timeout.
const SEND_LEASE_MS = 60_000;
const ALERT_KEPT_MS = 60 * 60_000;
// About as long as the relay's queue retried: past this, a phone has more recent things to show.
// By an alert's own age, because the attempts are the device's and count every alert's.
const ALERT_RETRIED_MS = 3 * 60_000;
const RETRY_DELAYS_MS = [1_000, 5_000, 15_000, 30_000, 60_000, 60_000] as const;

const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(RelayAgentActivityState));
const encodeState = Schema.encodeSync(Schema.fromJsonString(RelayAgentActivityState));
const AlertIdsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeAlertIds = Schema.encodeSync(AlertIdsJson);
const decodeAlertIds = Schema.decodeUnknownSync(AlertIdsJson);

export const migrate = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // What each device last showed, and when to look at it next. `claimed` names the alerts of a send
  // under way, so a crash in the middle is recognized afterwards.
  yield* sql`
    CREATE TABLE IF NOT EXISTS deliveries (
      device_id TEXT PRIMARY KEY,
      card TEXT,
      card_sent_at INTEGER,
      due_at INTEGER,
      resend INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER,
      claimed TEXT
    ) WITHOUT ROWID
  `;
  // Decided alerts stay for an hour, so a retried publish can't ring twice.
  yield* sql`
    CREATE TABLE IF NOT EXISTS alerts (
      device_id TEXT NOT NULL,
      alert_id TEXT NOT NULL,
      state TEXT NOT NULL,
      owed INTEGER NOT NULL,
      decided_at INTEGER NOT NULL,
      PRIMARY KEY (device_id, alert_id)
    ) WITHOUT ROWID
  `;
});

interface DeliveryRow {
  readonly device_id: string;
  readonly card: string | null;
  readonly card_sent_at: number | null;
  readonly due_at: number | null;
  readonly resend: number;
  readonly attempts: number;
  /** After a failed send, nothing goes out before this. */
  readonly retry_at: number | null;
  readonly claimed: string | null;
}

const EMPTY_DELIVERY: Omit<DeliveryRow, "device_id"> = {
  card: null,
  card_sent_at: null,
  due_at: null,
  resend: 0,
  attempts: 0,
  retry_at: null,
  claimed: null,
};

const readDelivery = Effect.fnUntraced(function* (deviceId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<DeliveryRow>`SELECT * FROM deliveries WHERE device_id = ${deviceId}`;
  return rows[0] ?? { device_id: deviceId, ...EMPTY_DELIVERY };
});

const writeDelivery = Effect.fnUntraced(function* (row: DeliveryRow) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT OR REPLACE INTO deliveries ${sql.insert({ ...row })}`;
});

export const deliveryOf = readDelivery;

/**
 * Looks at a device again at `at`, or earlier if it was already due. Returns when. A publish waits
 * for the retry of a failed send, or a busy thread would use up another thread's attempts.
 */
export const markDue = Effect.fn("ActivityDeliveryStore.markDue")(function* (
  deviceId: string,
  at: number,
  options?: { readonly resend?: boolean },
) {
  const stored = yield* readDelivery(deviceId);
  const row =
    options?.resend === true ? { ...stored, resend: 1, attempts: 0, retry_at: null } : stored;
  const wantedAt = Math.max(at, row.retry_at ?? at);
  const dueAt = row.due_at === null ? wantedAt : Math.min(row.due_at, wantedAt);
  if (row === stored && dueAt === row.due_at) return dueAt;
  yield* writeDelivery({ ...row, due_at: dueAt });
  return dueAt;
});

export const nextDueAt = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly due_at: number | null }>`
    SELECT min(due_at) AS due_at FROM deliveries
  `;
  return row?.due_at ?? null;
});

export const dueDevices = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const rows = yield* sql<{ readonly device_id: string }>`
    SELECT device_id FROM deliveries WHERE due_at <= ${now} ORDER BY due_at
  `;
  return rows.map((row) => row.device_id);
});

/** Whether an alert is still owed, or a send has not reported back. */
export const hasUnfinishedSends = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT 1 FROM alerts WHERE owed = 1
    UNION ALL SELECT 1 FROM deliveries WHERE claimed IS NOT NULL LIMIT 1
  `;
  return rows.length > 0;
});

export const pruneAlerts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  yield* sql`DELETE FROM alerts WHERE owed = 0 AND decided_at < ${now - ALERT_KEPT_MS}`;
});

const encodeCard = (aggregate: RelayAgentActivityAggregateState | null) =>
  aggregate === null ? null : JSON.stringify(aggregate);

const alertIdOf = (state: RelayAgentActivityState) =>
  JSON.stringify([state.environmentId, state.threadId, state.phase, state.updatedAt]);

/** Whether this device has a card to update. On Android it comes with the push token. */
const hasCard = (device: DeviceCopy) =>
  (device.platform === "android" ? device.push_token : device.activity_push_token) !== null;

const withoutTime = ({ updatedAt: _, ...rest }: RelayAgentActivityState) => JSON.stringify(rest);

/**
 * Whether a phone that shows the thread on its card should ring for this state. A new wait or result
 * is news. After a result, a host publishes the same one again only for a new run, while a changed
 * title is just a rename.
 */
const isNews = (previous: RelayAgentActivityState | null, state: RelayAgentActivityState) => {
  if (previous === null) return true;
  if (isAttentionPhase(state.phase)) return !isAttentionPhase(previous.phase);
  return previous.phase !== state.phase || withoutTime(previous) === withoutTime(state);
};

const sameThread = (a: RelayAgentActivityState, b: RelayAgentActivityState) =>
  a.environmentId === b.environmentId && a.threadId === b.threadId;

const owedAlerts = Effect.fnUntraced(function* (deviceId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly alert_id: string; readonly state: string }>`
    SELECT alert_id, state FROM alerts
    WHERE device_id = ${deviceId} AND owed = 1 ORDER BY decided_at, alert_id
  `;
  return rows.map((row) => ({ id: row.alert_id, state: Option.getOrNull(decodeState(row.state)) }));
});

/**
 * Records what a published state means for every device: an alert it owes, and a card to look at.
 * Call in the transaction that stores the thread. Returns when the first device is due.
 */
export const decidePublish = Effect.fn("ActivityDeliveryStore.decidePublish")(function* (input: {
  readonly previous: RelayAgentActivityState | null;
  readonly state: RelayAgentActivityState | null;
  readonly notificationsEnabled: boolean;
  readonly liveActivitiesEnabled: boolean;
}) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const { previous, state } = input;
  // A host repeats an update whose answer it didn't get. Postgres may have rung for it before a move.
  const isRepeat = previous !== null && state !== null && alertIdOf(previous) === alertIdOf(state);
  let firstDueAt: number | null = null;
  for (const device of yield* ActivityAccountStore.devices) {
    const preferences = parsePreferences(device.preferences_json);
    if (preferences === null) continue;
    // Only cards this publish can change. Their alerts then arrive with the card.
    const card =
      hasCard(device) && input.liveActivitiesEnabled && preferences.liveActivitiesEnabled;
    let due = card;
    // The phone hasn't rung for this thread's last alert yet, and now never will.
    const isOwed =
      state !== null &&
      (yield* owedAlerts(device.device_id)).some(
        (alert) => alert.state !== null && sameThread(alert.state, state),
      );
    if (
      state !== null &&
      !isRepeat &&
      input.notificationsEnabled &&
      !isExpiredAgentActivityState(state, now) &&
      shouldAlertForActivity({ ...state, preferences, nowMs: now }) &&
      (!card || isOwed || isNews(previous, state))
    ) {
      const owed = yield* sql`
        INSERT INTO alerts ${sql.insert({
          device_id: device.device_id,
          alert_id: alertIdOf(state),
          state: encodeState(state),
          owed: 1,
          decided_at: now,
        })}
        ON CONFLICT DO NOTHING RETURNING 1
      `;
      due ||= owed.length > 0;
    }
    if (!due) continue;
    const dueAt = yield* markDue(device.device_id, now);
    firstDueAt = firstDueAt === null ? dueAt : Math.min(firstDueAt, dueAt);
  }
  return firstDueAt;
});

export interface PlannedAlert {
  readonly id: string;
  readonly state: RelayAgentActivityState;
}

/** The next message for a device, built from what is true now. */
export type Plan =
  | { readonly kind: "none"; readonly lookAgainAt: number | null }
  | {
      readonly kind: "card";
      /** Null ends the card. */
      readonly aggregate: RelayAgentActivityAggregateState | null;
      readonly alerts: ReadonlyArray<PlannedAlert>;
    }
  | { readonly kind: "notification"; readonly alert: PlannedAlert };

/** Drops owed alerts that no longer describe their thread, then decides what to send. */
export const plan = Effect.fn("ActivityDeliveryStore.plan")(function* (device: DeviceCopy) {
  const now = yield* Clock.currentTimeMillis;
  const delivery = yield* readDelivery(device.device_id);
  const preferences = parsePreferences(device.preferences_json);
  const none = (lookAgainAt: number | null): Plan => ({ kind: "none", lookAgainAt });
  if (preferences === null) return none(null);

  const links = yield* ActivityAccountStore.links;
  const current = yield* ActivityAccountStore.threadStates;
  const alerts: Array<PlannedAlert> = [];
  for (const { id, state } of yield* owedAlerts(device.device_id)) {
    const latest = state && current.find((candidate) => sameThread(candidate, state));
    const allowed =
      state !== null &&
      latest?.phase === state.phase &&
      latest.updatedAt === state.updatedAt &&
      links.some(
        (link) => link.environmentId === state.environmentId && link.notificationsEnabled,
      ) &&
      shouldAlertForActivity({ ...state, preferences, nowMs: now });
    if (allowed) alerts.push({ id, state });
    else yield* settleAlerts(device.device_id, [id]);
  }

  const aggregate = preferences.liveActivitiesEnabled
    ? makeAggregateState({
        activeStates: yield* ActivityAccountStore.cardStates,
        terminalState: null,
        nowMs: now,
      })
    : null;
  const shown = parseAggregate(delivery.card);
  if (hasCard(device) && aggregate !== null) {
    const changed = encodeCard(shown) !== encodeCard(aggregate);
    if (!changed && alerts.length === 0 && delivery.resend === 0) {
      return none(aggregateExpiresAt(aggregate) + 1);
    }
    const urgent =
      alerts.length > 0 ||
      delivery.resend === 1 ||
      shown === null ||
      shown.activeCount !== aggregate.activeCount ||
      aggregate.activities.some((row) => isAttentionPhase(row.phase)) ||
      rowPhasesChanged(shown, aggregate);
    const allowedAt = (delivery.card_sent_at ?? 0) + MIN_LIVE_ACTIVITY_UPDATE_INTERVAL_MS;
    if (!urgent && now < allowedAt) return none(allowedAt);
    return { kind: "card", aggregate, alerts } satisfies Plan;
  }
  if (hasCard(device) && device.platform === "android") {
    return shown === null && alerts.length === 0 && delivery.resend === 0
      ? none(null)
      : ({ kind: "card", aggregate: null, alerts } satisfies Plan);
  }
  // An alert that no card can carry doesn't wait for the card to end.
  if (hasCard(device) && (alerts.length === 0 || device.push_token === null)) {
    // A card just started for a new thread waits for that thread's first state.
    const armedAt = device.remote_started_at === null ? null : Date.parse(device.remote_started_at);
    if (
      preferences.liveActivitiesEnabled &&
      armedAt !== null &&
      now - armedAt < FRESHLY_ARMED_GRACE_MS
    ) {
      return none(armedAt + FRESHLY_ARMED_GRACE_MS);
    }
    return { kind: "card", aggregate: null, alerts: [] } satisfies Plan;
  }
  const [alert] = alerts;
  if (alert === undefined) return none(null);
  if (device.push_token === null) {
    yield* settleAlerts(
      device.device_id,
      alerts.map(({ id }) => id),
    );
    return none(null);
  }
  return { kind: "notification", alert } satisfies Plan;
});

export const alertText = (alerts: ReadonlyArray<PlannedAlert>) =>
  alertForActivityRows(
    alerts.map(({ state }) => ({ ...state, status: statusForPhase(state.phase) })),
  );

const settleAlerts = Effect.fnUntraced(function* (
  deviceId: string,
  alertIds: ReadonlyArray<string>,
) {
  if (alertIds.length === 0) return;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE alerts SET owed = 0 WHERE device_id = ${deviceId} AND ${sql.in("alert_id", alertIds)}
  `;
});

/**
 * Records a send that is about to start. The device's next look moves past the send, so a publish
 * that arrives meanwhile shows up as an earlier one.
 */
export const claimSend = Effect.fn("ActivityDeliveryStore.claimSend")(function* (
  deviceId: string,
  alerts: ReadonlyArray<PlannedAlert>,
) {
  const row = yield* readDelivery(deviceId);
  const leaseUntil = (yield* Clock.currentTimeMillis) + SEND_LEASE_MS;
  yield* writeDelivery({
    ...row,
    due_at: leaseUntil,
    retry_at: null,
    claimed: encodeAlertIds(alerts.map((alert) => alert.id)),
  });
  return leaseUntil;
});

export type SendOutcome =
  /** The provider accepted it. */
  | "sent"
  /** The provider refused it, so nothing reached the phone. */
  | "refused"
  /** No answer. It may have reached the phone. */
  | "unknown";

/** Records how a send ended, and when to look at the device again. */
export const finishSend = Effect.fn("ActivityDeliveryStore.finishSend")(function* (input: {
  readonly device: DeviceCopy;
  readonly plan: Exclude<Plan, { readonly kind: "none" }>;
  readonly outcome: SendOutcome;
  readonly leaseUntil: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const { plan: sent, outcome, device } = input;
  const deviceId = device.device_id;
  const alerts = sent.kind === "card" ? sent.alerts : [sent.alert];
  const row = yield* readDelivery(deviceId);
  // An alert that may have rung is never sent again. Its card is, without a sound. One that was
  // refused is, unless it got too old. Others that wait behind it get their own try first.
  const alertIds = alerts.map((alert) => alert.id);
  if (outcome !== "refused") {
    yield* settleAlerts(deviceId, alertIds);
  } else if (alertIds.length > 0) {
    yield* sql`
      UPDATE alerts SET owed = 0
      WHERE device_id = ${deviceId} AND ${sql.in("alert_id", alertIds)}
        AND decided_at < ${now - ALERT_RETRIED_MS}
    `;
  }
  const owed = yield* sql`SELECT 1 FROM alerts WHERE device_id = ${deviceId} AND owed = 1 LIMIT 1`;
  const isRetried =
    outcome !== "sent" && (owed.length > 0 || row.attempts < RETRY_DELAYS_MS.length);
  const next = { ...row, claimed: null };
  if (outcome === "sent" && sent.kind === "card") {
    next.card = encodeCard(sent.aggregate);
    next.card_sent_at = now;
    next.resend = 0;
  }
  if (outcome === "unknown" && sent.kind === "card") next.resend = 1;
  next.attempts = isRetried ? row.attempts + 1 : 0;

  // After a notification, a card with nothing left to show still has to end.
  const cardChangesAt =
    sent.kind === "notification"
      ? hasCard(device)
        ? now
        : null
      : sent.aggregate === null
        ? null
        : aggregateExpiresAt(sent.aggregate) + 1;
  const wanted = owed.length > 0 ? now : cardChangesAt;
  const changedMeanwhile = row.due_at !== null && row.due_at < input.leaseUntil;
  const delay = RETRY_DELAYS_MS[Math.min(row.attempts, RETRY_DELAYS_MS.length - 1)]!;
  next.retry_at = isRetried ? now + delay : null;
  next.due_at =
    next.retry_at ?? (changedMeanwhile ? Math.min(row.due_at, wanted ?? row.due_at) : wanted);
  yield* writeDelivery(next);
});

/** A claim still held when a device is looked at belongs to a send that never reported back. */
export const recoverInterruptedSend = Effect.fn("ActivityDeliveryStore.recoverInterruptedSend")(
  function* (deviceId: string) {
    const row = yield* readDelivery(deviceId);
    if (row.claimed === null) return false;
    yield* settleAlerts(deviceId, decodeAlertIds(row.claimed));
    yield* writeDelivery({ ...row, claimed: null, resend: 1 });
    return true;
  },
);

export const lookAgainAt = Effect.fn("ActivityDeliveryStore.lookAgainAt")(function* (
  deviceId: string,
  at: number | null,
) {
  const row = yield* readDelivery(deviceId);
  if (row.due_at !== at) yield* writeDelivery({ ...row, due_at: at });
});

/** Drops what is known about a card whose token died or changed. */
export const forgetCard = Effect.fn("ActivityDeliveryStore.forgetCard")(function* (
  deviceId: string,
) {
  const row = yield* readDelivery(deviceId);
  yield* writeDelivery({ ...row, card: null, card_sent_at: null });
});

export const forgetDevice = Effect.fn("ActivityDeliveryStore.forgetDevice")(function* (
  deviceId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM deliveries WHERE device_id = ${deviceId}`;
  yield* sql`DELETE FROM alerts WHERE device_id = ${deviceId}`;
});

/** Starts sending for these devices from what Postgres last showed on them. */
export const startFrom = Effect.fn("ActivityDeliveryStore.startFrom")(function* (
  devices: ReadonlyArray<DeviceCopy>,
  now: number,
) {
  yield* clear;
  for (const device of devices) {
    const sentAt = Date.parse(device.last_live_activity_delivery_at ?? "");
    yield* writeDelivery({
      device_id: device.device_id,
      ...EMPTY_DELIVERY,
      card: device.last_aggregate_json,
      card_sent_at: Number.isNaN(sentAt) ? null : sentAt,
      due_at: now,
      resend: 1,
    });
  }
});

export const clear = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM deliveries`;
  yield* sql`DELETE FROM alerts`;
});

/**
 * The account's devices with the cards they show, and its threads. From here on this object looks
 * at no device any more, because Postgres sends the next card.
 */
export const handOver = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE deliveries SET due_at = NULL WHERE due_at IS NOT NULL`;
  const { devices, threads } = yield* ActivityAccountStore.exportState;
  return {
    devices: yield* Effect.forEach(devices, (device) =>
      Effect.map(readDelivery(device.device_id), (delivery) => ({
        ...device,
        last_aggregate_json: delivery.card,
        last_live_activity_delivery_at:
          delivery.card_sent_at === null
            ? null
            : DateTime.formatIso(DateTime.makeUnsafe(delivery.card_sent_at)),
      })),
    ),
    threads,
  } satisfies ActivityState;
});
