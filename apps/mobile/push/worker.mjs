const TOPIC = "com.columbuslabs.halo";
const TEAM_ID = "78PXX669LQ";
const LEASE_MS = 60_000;
const TTL_SECONDS = 300;
const JWT_CACHE_MS = 45 * 60_000;
const SAFE_APNS_REASONS = new Set([
  "ExpiredProviderToken",
  "InvalidProviderToken",
  "MissingProviderToken",
  "Forbidden",
  "Unregistered",
  "BadDeviceToken",
  "DeviceTokenNotForTopic",
  "TopicDisallowed",
  "BadTopic",
  "TooManyRequests",
]);
let cachedToken;
let pendingToken;
const MESSAGES = {
  completed: ["Turn complete", "A Halo turn has completed."],
  failed: ["Turn failed", "A Halo turn needs your attention."],
  approval: ["Approval requested", "A Halo turn needs your approval."],
  input: ["Input requested", "A Halo turn needs your input."],
};
const encoder = new TextEncoder();
const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

async function createToken(env, now) {
  if (
    cachedToken &&
    cachedToken.keyId === env.APNS_KEY_ID &&
    cachedToken.privateKey === env.APNS_PRIVATE_KEY &&
    now >= cachedToken.issuedAt &&
    now - cachedToken.issuedAt < JWT_CACHE_MS
  )
    return cachedToken.token;
  const pem = env.APNS_PRIVATE_KEY.replace(/\\n/g, "\n");
  const encoded = pem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
  const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "pkcs8",
    bytes,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const header = b64url(encoder.encode(JSON.stringify({ alg: "ES256", kid: env.APNS_KEY_ID })));
  const claims = b64url(
    encoder.encode(JSON.stringify({ iss: TEAM_ID, iat: Math.floor(now / 1000) })),
  );
  const input = `${header}.${claims}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    encoder.encode(input),
  );
  const token = `${input}.${b64url(signature)}`;
  cachedToken = { keyId: env.APNS_KEY_ID, privateKey: env.APNS_PRIVATE_KEY, issuedAt: now, token };
  return token;
}

async function signToken(env, now) {
  if (
    cachedToken &&
    cachedToken.keyId === env.APNS_KEY_ID &&
    cachedToken.privateKey === env.APNS_PRIVATE_KEY &&
    now >= cachedToken.issuedAt &&
    now - cachedToken.issuedAt < JWT_CACHE_MS
  )
    return cachedToken.token;
  if (
    pendingToken &&
    pendingToken.keyId === env.APNS_KEY_ID &&
    pendingToken.privateKey === env.APNS_PRIVATE_KEY
  )
    return pendingToken.promise;
  const entry = {
    keyId: env.APNS_KEY_ID,
    privateKey: env.APNS_PRIVATE_KEY,
    promise: createToken(env, now),
  };
  pendingToken = entry;
  try {
    return await entry.promise;
  } finally {
    if (pendingToken === entry) pendingToken = undefined;
  }
}

function validate(value, environment) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort().join(",");
  if (keys !== "environmentId,eventId,kind,occurredAt,threadId") return false;
  if (
    !["environmentId", "threadId", "eventId"].every(
      (k) => typeof value[k] === "string" && value[k].length > 0 && value[k].length <= 512,
    )
  )
    return false;
  if (
    value.environmentId !== environment ||
    !Object.hasOwn(MESSAGES, value.kind) ||
    !Number.isSafeInteger(value.occurredAt) ||
    value.occurredAt < 0
  )
    return false;
  try {
    encodeURIComponent(value.environmentId);
    encodeURIComponent(value.threadId);
  } catch {
    return false;
  }
  return true;
}

async function eventKey(event) {
  return b64url(
    await crypto.subtle.digest(
      "SHA-256",
      encoder.encode(JSON.stringify([event.environmentId, event.threadId, event.eventId])),
    ),
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") return json(200, { ok: true });
    if (url.pathname !== "/v1/events") return json(404, { error: "not_found" });
    if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
    if (
      !env.PUBLISH_TOKEN ||
      request.headers.get("authorization") !== `Bearer ${env.PUBLISH_TOKEN}`
    )
      return json(401, { error: "unauthorized" });
    if (
      !env.DB ||
      !env.HALO_ENVIRONMENT_ID ||
      !env.HALO_DEVICE_TOKEN ||
      !env.APNS_KEY_ID ||
      !env.APNS_PRIVATE_KEY ||
      !/^[a-fA-F0-9]{64}$/.test(env.HALO_DEVICE_TOKEN)
    )
      return json(503, { error: "unavailable" });
    let event;
    try {
      const raw = await request.text();
      if (raw.length > 8192) return json(400, { error: "invalid_event" });
      event = JSON.parse(raw);
    } catch {
      return json(400, { error: "invalid_event" });
    }
    if (!validate(event, env.HALO_ENVIRONMENT_ID)) return json(400, { error: "invalid_event" });
    const [title, body] = MESSAGES[event.kind];
    const payload = JSON.stringify({
      aps: { alert: { title, body }, sound: "default" },
      body: {
        deepLink: `/threads/${encodeURIComponent(event.environmentId)}/${encodeURIComponent(event.threadId)}`,
      },
    });
    if (encoder.encode(payload).length > 4096) return json(400, { error: "invalid_event" });
    const now = Date.now();
    const expiration = Math.floor((event.occurredAt + TTL_SECONDS * 1000) / 1000);
    if (expiration <= Math.floor(now / 1000)) return json(200, { status: "stale" });
    let key, lease;
    try {
      key = await eventKey(event);
      lease = crypto.randomUUID();
      const claimed =
        await env.DB.prepare(`INSERT INTO notification_events (event_key, status, lease_id, lease_until, updated_at)
        VALUES (?, 'sending', ?, ?, ?)
        ON CONFLICT(event_key) DO UPDATE SET status='sending', lease_id=excluded.lease_id, lease_until=excluded.lease_until, updated_at=excluded.updated_at
        WHERE notification_events.status='sending' AND notification_events.lease_until <= ?
        RETURNING event_key`)
          .bind(key, lease, now + LEASE_MS, now, now)
          .first();
      if (!claimed) {
        const existing = await env.DB.prepare(
          "SELECT status FROM notification_events WHERE event_key = ?",
        )
          .bind(key)
          .first();
        if (existing?.status === "sent") return json(200, { status: "duplicate" });
        if (existing?.status === "permanent_failure")
          return json(422, { error: "permanent_failure" });
        return json(409, { error: "in_progress" });
      }
    } catch {
      return json(503, { error: "unavailable" });
    }

    let outcome = "retry";
    let reason;
    try {
      const jwt = await signToken(env, now);
      if (expiration <= Math.floor(Date.now() / 1000)) {
        await env.DB.prepare(
          "UPDATE notification_events SET status = 'sent', lease_id = NULL, lease_until = 0, updated_at = ? WHERE event_key = ? AND status = 'sending' AND lease_id = ?",
        )
          .bind(Date.now(), key, lease)
          .run();
        return json(200, { status: "stale" });
      }
      const response = await fetch(`https://api.push.apple.com/3/device/${env.HALO_DEVICE_TOKEN}`, {
        method: "POST",
        headers: {
          authorization: `bearer ${jwt}`,
          "apns-topic": TOPIC,
          "apns-push-type": "alert",
          "apns-priority": "10",
          "apns-expiration": String(expiration),
          "apns-collapse-id": key,
          "content-type": "application/json",
        },
        body: payload,
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        try {
          const value = (await response.json())?.reason;
          if (SAFE_APNS_REASONS.has(value)) reason = value;
        } catch {}
      }
      const expiredProviderToken = response.status === 403 && reason === "ExpiredProviderToken";
      if (expiredProviderToken) cachedToken = undefined;
      outcome = response.ok
        ? "sent"
        : response.status === 429 || response.status >= 500 || expiredProviderToken
          ? "retry"
          : "permanent_failure";
    } catch {
      outcome = "retry";
    }
    try {
      if (outcome === "retry") {
        await env.DB.prepare(
          "UPDATE notification_events SET lease_until = 0, updated_at = ? WHERE event_key = ? AND status = 'sending' AND lease_id = ?",
        )
          .bind(Date.now(), key, lease)
          .run();
        return json(503, { error: "delivery_retry", ...(reason ? { reason } : {}) });
      }
      const result = await env.DB.prepare(
        "UPDATE notification_events SET status = ?, lease_id = NULL, lease_until = 0, updated_at = ? WHERE event_key = ? AND status = 'sending' AND lease_id = ?",
      )
        .bind(outcome, Date.now(), key, lease)
        .run();
      if (result.meta?.changes !== 1) return json(503, { error: "unavailable" });
      return outcome === "sent"
        ? json(200, { status: "sent" })
        : json(422, { error: "permanent_failure", ...(reason ? { reason } : {}) });
    } catch {
      return json(503, { error: "unavailable" });
    }
  },
};
