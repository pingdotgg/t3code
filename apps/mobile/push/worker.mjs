const TOPIC = "com.columbuslabs.halo";
const TEAM_ID = "78PXX669LQ";
const LEASE_MS = 60_000;
const TTL_SECONDS = 300;
const RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60_000;
const RECEIPT_CLEANUP_LIMIT = 1_000;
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
const TITLE_PREFIX = { failed: "Failed", approval: "Approval needed", input: "Input needed" };
const TEXT_FIELDS = { title: 200, preview: 400 };

/** Names the thread and quotes the reply or error; events without them keep the generic text. */
function alertText(event) {
  const [genericTitle, genericBody] = MESSAGES[event.kind];
  if (!event.title) return { title: genericTitle, body: event.preview ?? genericBody };
  const prefix = TITLE_PREFIX[event.kind];
  return {
    title: prefix ? `${prefix} · ${event.title}` : event.title,
    body: event.preview ?? (event.kind === "completed" ? "Finished" : genericBody),
  };
}
const encoder = new TextEncoder();
const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const json = (status, body, retryAfter) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...(retryAfter === undefined ? {} : { "retry-after": String(retryAfter) }),
    },
  });

const sha256 = (text) => crypto.subtle.digest("SHA-256", encoder.encode(text));

async function authorized(header, token) {
  if (!header || !token) return false;
  const [provided, expected] = await Promise.all([sha256(header), sha256(`Bearer ${token}`)]);
  return crypto.subtle.timingSafeEqual(provided, expected);
}

function retryAfterSeconds(value, now) {
  if (!value) return undefined;
  if (/^\d{1,9}$/.test(value)) return Number(value);
  const date = Date.parse(value);
  if (!Number.isFinite(date) || new Date(date).toUTCString() !== value) return undefined;
  return Math.max(0, Math.ceil((date - now) / 1000));
}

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
  const hasTarget = Object.hasOwn(value, "targetThreadId");
  const keys = Object.keys(value)
    .filter((key) => !Object.hasOwn(TEXT_FIELDS, key))
    .sort()
    .join(",");
  const expectedKeys = hasTarget
    ? "environmentId,eventId,kind,occurredAt,targetThreadId,threadId"
    : "environmentId,eventId,kind,occurredAt,threadId";
  if (keys !== expectedKeys) return false;
  for (const [key, limit] of Object.entries(TEXT_FIELDS)) {
    if (!Object.hasOwn(value, key)) continue;
    const text = value[key];
    if (typeof text !== "string" || !text.trim() || text.length > limit) return false;
  }
  const ids = [value.environmentId, value.threadId, value.eventId];
  if (hasTarget) ids.push(value.targetThreadId);
  if (!ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 512)) return false;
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
    if (hasTarget) encodeURIComponent(value.targetThreadId);
  } catch {
    return false;
  }
  return true;
}

async function hashKey(parts) {
  return b64url(await sha256(JSON.stringify(parts)));
}

export default {
  async scheduled(_controller, env) {
    const now = Date.now();
    await env.DB.prepare(`DELETE FROM notification_events WHERE event_key IN (
      SELECT event_key FROM notification_events
      WHERE updated_at < ? AND lease_until <= ?
      ORDER BY updated_at LIMIT ?
    )`)
      .bind(now - RECEIPT_RETENTION_MS, now, RECEIPT_CLEANUP_LIMIT)
      .run();
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") return json(200, { ok: true });
    if (url.pathname !== "/v1/events") return json(404, { error: "not_found" });
    if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
    if (!(await authorized(request.headers.get("authorization"), env.PUBLISH_TOKEN)))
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
    const now = Date.now();
    if (event.occurredAt > now + TTL_SECONDS * 1000) return json(400, { error: "invalid_event" });
    const expiration = Math.floor((event.occurredAt + TTL_SECONDS * 1000) / 1000);
    if (expiration <= Math.floor(now / 1000)) return json(200, { status: "stale" });
    const { title, body } = alertText(event);
    const targetThreadId = event.targetThreadId ?? event.threadId;
    const payload = JSON.stringify({
      aps: {
        alert: { title, body },
        sound: "default",
        "thread-id": await hashKey([event.environmentId, targetThreadId]),
      },
      body: {
        deepLink: `/threads/${encodeURIComponent(event.environmentId)}/${encodeURIComponent(targetThreadId)}`,
      },
    });
    if (encoder.encode(payload).length > 4096) return json(400, { error: "invalid_event" });
    let key, lease;
    try {
      // Preserve the original receipt identity across navigation-only changes.
      key = await hashKey([event.environmentId, event.threadId, event.eventId]);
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
          "SELECT status, lease_until FROM notification_events WHERE event_key = ?",
        )
          .bind(key)
          .first();
        if (existing?.status === "sent") return json(200, { status: "duplicate" });
        if (existing?.status === "permanent_failure")
          return json(422, { error: "permanent_failure" });
        const retryAfter = Math.max(1, Math.ceil(((existing?.lease_until ?? now) - now) / 1000));
        return json(409, { error: "in_progress" }, retryAfter);
      }
    } catch {
      return json(503, { error: "unavailable" });
    }

    let outcome = "retry";
    let reason;
    let retryAfter;
    try {
      const jwt = await signToken(env, Date.now());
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
      if (expiredProviderToken && cachedToken?.token === jwt) cachedToken = undefined;
      if (response.status === 429 || response.status >= 500)
        retryAfter = retryAfterSeconds(response.headers.get("retry-after"), Date.now());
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
        return json(503, { error: "delivery_retry", ...(reason ? { reason } : {}) }, retryAfter);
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
