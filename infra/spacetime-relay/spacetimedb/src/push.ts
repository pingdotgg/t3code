// APNs and FCM requests for alert pushes (`deliver_push`) and lock-screen card
// updates (`deliver_card`).
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";

import {
  appPath,
  isTerminal,
  needsAttention,
  STATUS,
  truncate,
  type AggregateRow,
  type Phase,
} from "./cards.ts";
import { TIMEOUT, type Http } from "./http.ts";
import type { ApnsConfig, FcmConfig } from "./index.ts";
import type { ActivityRow, Ctx, PushDelivery, PushDevice } from "./schema.ts";
import { es256Jwt, rs256Jwt } from "./jwt.ts";

/** Whether a thread entering the phase alerts. */
export const alerts = (phase: string) => isTerminal(phase) || needsAttention(phase);

// A run that ended longer ago than this was missed, not news, so it doesn't alert.
const TERMINAL_ALERT_FRESHNESS_MICROS = 2n * 60n * 1_000_000n;

/** Whether a thread that changed at `changedMicros` still alerts at `nowMicros`. */
export const alertIsFresh = (phase: string, changedMicros: bigint, nowMicros: bigint) =>
  !isTerminal(phase) || nowMicros - changedMicros <= TERMINAL_ALERT_FRESHNESS_MICROS;

/** One alert for several threads that needed attention, or finished, together. */
export const groupedAlert = (phase: string, threadTitles: string[]) => ({
  title: `${threadTitles.length} agents ${needsAttention(phase) ? "need attention" : "finished"}`,
  body: truncate(threadTitles.join(", "), 240),
});

const alertText = (threadTitle: string, phase: string, projectTitle: string) => ({
  title: truncate(threadTitle, 120),
  body: truncate(`${STATUS[phase as Phase]}: ${truncate(projectTitle, 120)}`, 120),
});

/** What the lock screen says for the card rows that alert, if any. */
export const cardAlert = (rows: AggregateRow[]) =>
  rows.length > 1
    ? groupedAlert(
        rows[0]!.phase,
        rows.map((row) => row.threadTitle),
      )
    : rows[0] && alertText(rows[0].threadTitle, rows[0].phase, rows[0].projectTitle);

/** The threads of alerts grouped into one push: oldest queued first, each once. */
export const groupKeys = (
  rows: ReadonlyArray<{ scheduled_id: bigint; activity_keys: string[] }>,
) => [
  ...new Set(
    [...rows]
      .sort((a, b) => (a.scheduled_id < b.scheduled_id ? -1 : 1))
      .flatMap((row) => row.activity_keys),
  ),
];

/** The alert for one thread transition. */
export function alertFields(environmentId: string, activity: ActivityRow) {
  const updatedAt = `${activity.updated_at.microsSinceUnixEpoch}`;
  return {
    ...alertText(activity.thread_title, activity.phase, activity.project_title),
    environment_id: environmentId,
    thread_id: activity.thread_id,
    deep_link: appPath(activity.deep_link),
    // Stacks a thread's alerts together on both platforms; "" for a grouped alert.
    alert_group: JSON.stringify([environmentId, activity.thread_id]),
    // 64 hex characters, the most `apns-collapse-id` takes. A resend of the
    // same alert carries the same id: Android shows it once, and iOS replaces
    // the earlier notification with it (see `deliver_push`).
    alert_id: bytesToHex(
      sha256(JSON.stringify([environmentId, activity.thread_id, activity.phase, updatedAt])),
    ),
  };
}

// The alert a delivery sends now: its threads that still need it and that the
// device's account still sees, or null when none do.
export function deliveryAlert(ctx: Ctx, device: PushDevice, delivery: PushDelivery) {
  const rows = delivery.activity_keys.flatMap((key) => {
    const row = ctx.db.agent_activity.key.find(key);
    const current =
      row &&
      (delivery.kind === "attention"
        ? needsAttention(row.phase)
        : isTerminal(row.phase) &&
          alertIsFresh(
            row.phase,
            row.updated_at.microsSinceUnixEpoch,
            ctx.timestamp.microsSinceUnixEpoch,
          ));
    const seen =
      current &&
      Array.from(ctx.db.environment_link.environment.filter(row.environment)).some((link) =>
        link.owner.equals(device.owner),
      );
    return seen ? [row] : [];
  });
  const first = rows[0];
  const env = first && ctx.db.environment.identity.find(first.environment);
  if (!first || !env) return null;
  const alert = alertFields(env.environment_id, first);
  if (rows.length === 1) return alert;
  // Opens the app's overview: one visible thread must not hide the others' alerts.
  return {
    ...alert,
    ...groupedAlert(
      first.phase,
      rows.map((row) => row.thread_title),
    ),
    thread_id: "",
    deep_link: "/",
    alert_group: "",
  };
}

/** `dead` means the provider says the token will never work again. */
export type PushResult = { status: number; reason: string; dead: boolean };

// Reads one field of a JSON response body; "" when it is missing or not JSON.
function jsonField<Body>(text: string, pick: (body: Body) => unknown) {
  try {
    return String(pick(JSON.parse(text) as Body) ?? "");
  } catch {
    return "";
  }
}

// APNs answers 429 TooManyProviderTokenUpdates when the provider token changes
// more than about every 20 minutes. Quantizing iat to 45-minute windows (tokens
// live 60) and signing deterministically gives every module instance the same
// token for a window; this cache only saves re-signing it.
const APNS_TOKEN_WINDOW_SECONDS = 45 * 60;
let apnsToken: { key: string; jwt: string } | undefined;

// The app itself or a build of it like `<app>.dev`.
const isAppVariant = (bundleId: string, app: string) =>
  bundleId === app || bundleId.startsWith(`${app}.`);

function apnsProviderToken(config: ApnsConfig, nowMs: number) {
  const now = Math.floor(nowMs / 1000);
  const iat = now - (now % APNS_TOKEN_WINDOW_SECONDS);
  const key = [config.apns_team_id, config.apns_key_id, config.apns_private_key, iat].join("\n");
  if (apnsToken?.key !== key) {
    const jwt = es256Jwt(
      { alg: "ES256", kid: config.apns_key_id },
      { iss: config.apns_team_id, iat },
      config.apns_private_key,
    );
    apnsToken = { key, jwt };
  }
  return apnsToken.jwt;
}

const DEAD_APNS_REASONS = new Set(["BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered"]);

/** One APNs request. A `liveactivity` push goes to the Live Activity's own token. */
export type ApnsPush = {
  token: string;
  type: "alert" | "liveactivity";
  priority: "5" | "10";
  payload: object;
  collapseId?: string; // `apns-collapse-id`: a later push with the same id replaces this one
};

export type Alert = ReturnType<typeof alertFields>;

export function alertApns(device: PushDevice, alert: Alert): ApnsPush {
  return {
    token: device.push_token,
    type: "alert",
    priority: "10",
    collapseId: alert.alert_id,
    payload: {
      aps: {
        alert: { title: alert.title, body: alert.body },
        sound: "default",
        "thread-id": alert.alert_group || "t3-agent-alerts",
      },
      // Expo exposes only `body` of a remote push as the notification's data.
      // A grouped alert names no thread, so the app neither opens nor hides it as one.
      body: alert.thread_id
        ? {
            environmentId: alert.environment_id,
            threadId: alert.thread_id,
            deepLink: alert.deep_link,
          }
        : { deepLink: alert.deep_link },
    },
  };
}

export function sendApns(
  http: Http,
  config: ApnsConfig,
  device: PushDevice,
  push: ApnsPush,
  nowMs: number,
): PushResult {
  // Dev builds get sandbox tokens and their own bundle id, so the device's
  // registration overrides the operator defaults. Any identity can register a
  // device, so its bundle id counts only as a variant of the operator's app.
  const environment = device.aps_environment || config.apns_environment;
  const base =
    environment === "sandbox" ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com";
  const topic = isAppVariant(device.bundle_id, config.apns_bundle_id)
    ? device.bundle_id
    : config.apns_bundle_id;
  const response = http.fetch(`${base}/3/device/${encodeURIComponent(push.token)}`, {
    method: "POST",
    headers: {
      authorization: `bearer ${apnsProviderToken(config, nowMs)}`,
      "apns-push-type": push.type,
      "apns-topic": push.type === "liveactivity" ? `${topic}.push-type.liveactivity` : topic,
      "apns-priority": push.priority,
      ...(push.collapseId ? { "apns-collapse-id": push.collapseId } : {}),
    },
    body: JSON.stringify(push.payload),
    timeout: TIMEOUT,
  });
  const reason = jsonField<{ reason?: string }>(response.text(), (body) => body.reason);
  return {
    status: response.status,
    reason,
    dead: response.status === 410 || (response.status === 400 && DEAD_APNS_REASONS.has(reason)),
  };
}

type GoogleError = {
  error?: string | { status?: string; details?: { errorCode?: string }[] };
};

// Google access tokens last an hour; refresh five minutes early.
let fcmToken: { key: string; token: string; expiresAtMs: number } | undefined;

function fcmAccessToken(http: Http, config: FcmConfig, nowMs: number) {
  const url = "https://oauth2.googleapis.com/token";
  const key = [config.fcm_client_email, config.fcm_private_key].join("\n");
  if (fcmToken?.key === key && fcmToken.expiresAtMs > nowMs) return fcmToken.token;
  const iat = Math.floor(nowMs / 1000);
  const assertion = rs256Jwt(
    { alg: "RS256", typ: "JWT" },
    {
      iss: config.fcm_client_email,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: url,
      iat,
      exp: iat + 3600,
    },
    config.fcm_private_key,
  );
  const response = http.fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `grant_type=${encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer")}&assertion=${assertion}`,
    timeout: TIMEOUT,
  });
  const text = response.text();
  const token = jsonField<{ access_token?: string }>(text, (body) => body.access_token);
  if (response.status !== 200 || !token) {
    const error = jsonField<GoogleError>(text, (body) => body.error);
    throw new Error(`OAuth token request failed (${response.status} ${error})`);
  }
  const expiresIn = Number(jsonField<{ expires_in?: number }>(text, (body) => body.expires_in));
  fcmToken = { key, token, expiresAtMs: nowMs + ((expiresIn || 3600) - 300) * 1000 };
  return token;
}

// Whether the phone's build matches `user_hash`: 2.4.0 and later. Builds
// before it, and versions that don't parse, only read `user_id`.
function readsUserHash(appVersion: string) {
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?(-[^+]*)?(?:\+.*)?$/.exec(appVersion.trim());
  if (!match) return false;
  const [major, minor, patch] = [match[1], match[2], match[3] ?? "0"].map(Number) as [
    number,
    number,
    number,
  ];
  if (major !== 2) return major > 2;
  if (minor !== 4) return minor > 4;
  return patch > 0 || match[4] === undefined;
}

/**
 * Who an Android push is for. The phone drops one for another device or
 * account; the hash keeps the account id from Google.
 */
export function androidRecipient(device: PushDevice) {
  return {
    device_id: device.device_id,
    user_hash: bytesToHex(sha256(utf8ToBytes(`${device.account_id}:${device.device_id}`))),
    ...(readsUserHash(device.app_version) ? {} : { user_id: device.account_id }),
  };
}

/** Data-only, so the app's receiver (AgentNotifications.kt) posts the alert. */
export function alertFcmData(device: PushDevice, alert: Alert, nowMs: number) {
  // It drops messages whose device, account or send time do not match it.
  // `agent_alert` leaves the live card alone; `agent_activity` messages carry
  // the card, and one without it would clear the card.
  return {
    t3_kind: "agent_alert",
    ...androidRecipient(device),
    updated_at: String(nowMs),
    alert_id: alert.alert_id,
    alert_title: alert.title,
    alert_body: alert.body,
    alert_path: alert.deep_link,
    ...(alert.alert_group ? { alert_group: alert.alert_group } : {}),
  };
}

export function sendFcm(
  http: Http,
  config: FcmConfig,
  device: PushDevice,
  data: Record<string, string>,
  nowMs: number,
  android: Record<string, string> = {},
): PushResult {
  const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(config.fcm_project_id)}/messages:send`;
  const body = JSON.stringify({
    message: {
      token: device.push_token,
      data,
      android: {
        priority: "HIGH",
        ttl: "300s",
        ...android,
        ...(device.bundle_id ? { restricted_package_name: device.bundle_id } : {}),
      },
    },
  });
  for (let retried = false; ; retried = true) {
    const response = http.fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${fcmAccessToken(http, config, nowMs)}`,
        "content-type": "application/json",
      },
      body,
      timeout: TIMEOUT,
    });
    // Google can revoke a cached token early: drop it and retry once.
    if (response.status === 401 && !retried) {
      fcmToken = undefined;
      continue;
    }
    const reason = jsonField<GoogleError>(response.text(), ({ error }) =>
      typeof error === "object"
        ? (error.details?.find((detail) => detail.errorCode)?.errorCode ?? error.status)
        : error,
    );
    // Only FCM's own verdict: a bare 404 is as likely a wrong URL or project.
    return { status: response.status, reason, dead: reason === "UNREGISTERED" };
  }
}
