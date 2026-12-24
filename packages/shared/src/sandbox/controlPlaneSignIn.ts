/**
 * Signing in to an sbxctl control plane at the issuer it names (`GET /v1` → `signIn`), as `sbx
 * login` does: OIDC discovery, a device code (RFC 8628), then the refresh token. No issuer is
 * known here; the S3 server (for pages) and the mobile app both run it.
 */
import { type SandboxControlPlane, SandboxOperationError } from "@t3tools/contracts/sandbox";

import {
  controlPlaneBase,
  type ControlPlaneFetch,
  controlPlaneSignInHeaders,
} from "./controlPlane.ts";

/** How a control plane signs people in, as its `GET /v1` says. */
export interface ControlPlaneSignInMethod {
  readonly kind: "oidc";
  readonly issuer: string;
  readonly clientId: string;
  readonly scopes: ReadonlyArray<string>;
  readonly audience?: string | undefined;
}

/** A kept sign-in to one control plane. */
export interface ControlPlaneSession {
  readonly url: string;
  readonly issuer: string;
  readonly clientId: string;
  /** Sent as `Authorization: Bearer`: the ID token where the issuer gave one, else the access token. */
  readonly token: string;
  /** Sent beside an ID token (`x-sbx-access-token`): an issuer that leaves the email out of the
   * ID token says it when asked with this one. */
  readonly accessToken?: string | undefined;
  readonly refreshToken?: string | undefined;
  /** Epoch seconds. */
  readonly expiresAt?: number | undefined;
  readonly email?: string | undefined;
  readonly person?: string | undefined;
  readonly admin?: boolean | undefined;
}

/** A sign-in waiting for the person to approve it at the issuer. */
export interface PendingControlPlaneSignIn {
  readonly url: string;
  readonly method: ControlPlaneSignInMethod;
  readonly tokenEndpoint: string;
  readonly deviceCode: string;
  readonly userCode: string;
  /** Where to approve it: with the code in it when the issuer gives one. */
  readonly verificationUri: string;
  /** Seconds between polls. */
  readonly interval: number;
  /** Epoch milliseconds. */
  readonly expiresAt: number;
}

const failure = (message: string) => new SandboxOperationError({ message });

const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

const form = (fields: Record<string, string | undefined>) =>
  Object.entries(fields)
    .filter((entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== "")
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");

const postForm = (
  get: ControlPlaneFetch,
  url: string,
  fields: Record<string, string | undefined>,
) =>
  get(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: form(fields),
  });

const readJson = async (response: Response): Promise<Record<string, unknown>> => {
  try {
    const value = (await response.json()) as unknown;
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/** The `exp` of a JWT, without checking it (the control plane does). */
export function tokenExpiry(token: string): number | undefined {
  const part = token.split(".")[1];
  if (!part) return undefined;
  try {
    const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const exp = (JSON.parse(atob(padded)) as { exp?: unknown }).exp;
    return typeof exp === "number" ? exp : undefined;
  } catch {
    return undefined;
  }
}

/** How the control plane at `url` signs people in; null when it takes whoever reaches it. */
async function controlPlaneSignInMethod(
  url: string,
  get: ControlPlaneFetch = fetch,
): Promise<ControlPlaneSignInMethod | null> {
  const base = controlPlaneBase(url);
  let response: Response;
  try {
    response = await get(`${base}/v1`, { method: "GET", headers: { accept: "application/json" } });
  } catch (cause) {
    throw failure(
      `Could not reach the control plane at ${base}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  const about = await readJson(response);
  if (!response.ok || about.name !== "sbxctl") {
    throw failure(`${base} is not an sbxctl control plane.`);
  }
  const signIn = about.signIn as Record<string, unknown> | null | undefined;
  if (!signIn) return null;
  const issuer = str(signIn.issuer);
  const clientId = str(signIn.clientId);
  if (signIn.kind !== "oidc" || !issuer || !clientId) {
    throw failure(`The control plane at ${base} signs people in a way this app does not know.`);
  }
  const scopes = Array.isArray(signIn.scopes)
    ? signIn.scopes.filter((scope): scope is string => typeof scope === "string")
    : [];
  const audience = str(signIn.audience);
  return { kind: "oidc", issuer, clientId, scopes, ...(audience ? { audience } : {}) };
}

const discover = async (issuer: string, get: ControlPlaneFetch) => {
  const response = await get(`${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`, {
    method: "GET",
    headers: { accept: "application/json" },
  }).catch((cause: unknown) => {
    throw failure(
      `Could not reach ${issuer}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  });
  const config = await readJson(response);
  return {
    deviceEndpoint: str(config.device_authorization_endpoint),
    tokenEndpoint: str(config.token_endpoint),
  };
};

/** Starts a sign-in: the code to show, and where the person approves it. */
async function startControlPlaneSignIn(
  url: string,
  get: ControlPlaneFetch = fetch,
  now: () => number = Date.now,
): Promise<PendingControlPlaneSignIn> {
  const base = controlPlaneBase(url);
  const method = await controlPlaneSignInMethod(base, get);
  if (!method) throw failure(`The control plane at ${base} needs no sign-in.`);
  const { deviceEndpoint, tokenEndpoint } = await discover(method.issuer, get);
  if (!deviceEndpoint || !tokenEndpoint) {
    throw failure(`${method.issuer} has no sign-in with a device code.`);
  }
  const response = await postForm(get, deviceEndpoint, {
    client_id: method.clientId,
    scope: method.scopes.join(" "),
    resource: method.audience,
  });
  const device = await readJson(response);
  const deviceCode = str(device.device_code);
  const userCode = str(device.user_code);
  const verificationUri = str(device.verification_uri_complete) ?? str(device.verification_uri);
  if (!response.ok || !deviceCode || !userCode || !verificationUri) {
    throw failure(
      `${method.issuer} would not start a sign-in: ${str(device.error_description) ?? str(device.error) ?? `HTTP ${response.status}`}.`,
    );
  }
  const interval = typeof device.interval === "number" ? Math.max(1, device.interval) : 5;
  const expiresIn = typeof device.expires_in === "number" ? device.expires_in : 600;
  return {
    url: base,
    method,
    tokenEndpoint,
    deviceCode,
    userCode,
    verificationUri,
    interval,
    expiresAt: now() + expiresIn * 1000,
  };
}

const sessionFrom = (
  url: string,
  method: Pick<ControlPlaneSignInMethod, "issuer" | "clientId">,
  answer: Record<string, unknown>,
  now: number,
  before?: ControlPlaneSession,
): ControlPlaneSession | null => {
  const idToken = str(answer.id_token);
  const accessToken = str(answer.access_token);
  const token = idToken ?? accessToken;
  if (!token) return null;
  const expiresIn = typeof answer.expires_in === "number" ? answer.expires_in : undefined;
  const expiresAt =
    tokenExpiry(token) ??
    (expiresIn !== undefined ? Math.floor(now / 1000) + expiresIn : undefined);
  // An issuer that gives no new refresh token means the one there is stays good.
  const refreshToken = str(answer.refresh_token) ?? before?.refreshToken;
  return {
    url,
    issuer: method.issuer,
    clientId: method.clientId,
    token,
    ...(idToken && accessToken ? { accessToken } : {}),
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(before?.email ? { email: before.email } : {}),
    ...(before?.person ? { person: before.person } : {}),
    ...(before?.admin !== undefined ? { admin: before.admin } : {}),
  };
};

const sleepFor = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(failure("The sign-in was cancelled."));
    // oxlint-disable-next-line effecttsgo/global-timers -- Plain promises, called outside an Effect runtime.
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(failure("The sign-in was cancelled."));
      },
      { once: true },
    );
  });

/** Waits until the person has approved the sign-in at the issuer, or it ends. */
async function finishControlPlaneSignIn(
  pending: PendingControlPlaneSignIn,
  options: {
    readonly fetch?: ControlPlaneFetch | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly now?: (() => number) | undefined;
    readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  } = {},
): Promise<ControlPlaneSession> {
  const get = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? sleepFor;
  let interval = pending.interval;
  while (now() < pending.expiresAt) {
    await sleep(interval * 1000, options.signal);
    let response: Response;
    try {
      response = await postForm(get, pending.tokenEndpoint, {
        grant_type: DEVICE_CODE_GRANT,
        device_code: pending.deviceCode,
        client_id: pending.method.clientId,
      });
    } catch {
      continue;
    }
    const answer = await readJson(response);
    if (response.ok) {
      const session = sessionFrom(pending.url, pending.method, answer, now());
      if (!session) throw failure(`${pending.method.issuer} answered without a token.`);
      return session;
    }
    const error = str(answer.error);
    if (error === "authorization_pending") continue;
    if (error === "slow_down") {
      interval += 5;
      continue;
    }
    throw failure(
      error === "access_denied"
        ? "The sign-in was declined."
        : error === "expired_token"
          ? "The sign-in code expired. Start again."
          : `${pending.method.issuer} refused the sign-in: ${str(answer.error_description) ?? error ?? `HTTP ${response.status}`}.`,
    );
  }
  throw failure("The sign-in code expired. Start again.");
}

/**
 * A new token from the refresh token; null when the issuer no longer takes it. Fails, keeping
 * nothing from it, when the issuer could not be asked (offline, or it answered with a 5xx).
 */
async function refreshControlPlaneSession(
  session: ControlPlaneSession,
  get: ControlPlaneFetch = fetch,
  now: () => number = Date.now,
): Promise<ControlPlaneSession | null> {
  if (!session.refreshToken) return null;
  const { tokenEndpoint } = await discover(session.issuer, get);
  if (!tokenEndpoint) throw failure(`${session.issuer} could not renew the sign-in.`);
  const response = await postForm(get, tokenEndpoint, {
    grant_type: "refresh_token",
    refresh_token: session.refreshToken,
    client_id: session.clientId,
  });
  if (response.status >= 500) throw failure(`${session.issuer} could not renew the sign-in.`);
  const answer = await readJson(response);
  if (!response.ok || answer.error) return null;
  return sessionFrom(session.url, session, answer, now(), session);
}

/** What a sandbox request carries for this sign-in. */
function controlPlaneFromSession(session: ControlPlaneSession): SandboxControlPlane {
  return {
    url: session.url,
    token: session.token,
    ...(session.accessToken ? { accessToken: session.accessToken } : {}),
  };
}

/** Who the control plane takes this sign-in for (`GET /v1/me`). */
async function controlPlaneWhoami(
  controlPlane: SandboxControlPlane,
  get: ControlPlaneFetch = fetch,
): Promise<{
  readonly person: string;
  readonly email: string | null;
  readonly admin?: boolean | undefined;
} | null> {
  const base = controlPlaneBase(controlPlane.url);
  try {
    const response = await get(`${base}/v1/me`, {
      method: "GET",
      headers: {
        accept: "application/json",
        ...controlPlaneSignInHeaders(controlPlane),
      },
    });
    if (!response.ok) return null;
    const me = await readJson(response);
    const person = str(me.person);
    const admin = typeof me.admin === "boolean" ? me.admin : undefined;
    return person
      ? { person, email: str(me.email) ?? null, ...(admin !== undefined ? { admin } : {}) }
      : null;
  } catch {
    return null;
  }
}

/** Where sign-ins are kept, by control plane address. */
export interface ControlPlaneSessionStore {
  readonly read: (url: string) => Promise<ControlPlaneSession | null>;
  readonly write: (url: string, session: ControlPlaneSession | null) => Promise<void>;
}

/** What a client shows of its sign-in to a control plane. */
export interface ControlPlaneSignInState {
  readonly url: string;
  readonly signedIn: boolean;
  readonly email: string | null;
  readonly person: string | null;
  readonly admin?: boolean | undefined;
}

/**
 * Sign-ins kept in `store`, renewed a minute before they end (one renewal at a time per control
 * plane: an issuer that hands out a new refresh token each time takes the old one only once).
 */
export function createControlPlaneSignIns(options: {
  readonly store: ControlPlaneSessionStore;
  readonly fetch?: ControlPlaneFetch | undefined;
  readonly now?: (() => number) | undefined;
  /** Waits between polls of the issuer (tests pass one that does not). */
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
}) {
  const get = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const renewing = new Map<string, Promise<ControlPlaneSession | null>>();

  const renew = (session: ControlPlaneSession): Promise<ControlPlaneSession | null> => {
    const running = renewing.get(session.url);
    if (running) return running;
    // Only a refusal ends the sign-in: one the issuer could not be asked about is kept, and used
    // while it is still good, to be renewed on the next request.
    const next = refreshControlPlaneSession(session, get, now)
      .then(
        async (fresh) => {
          await options.store.write(session.url, fresh);
          return fresh;
        },
        () =>
          session.expiresAt === undefined || session.expiresAt > now() / 1000 ? session : null,
      )
      .finally(() => renewing.delete(session.url));
    renewing.set(session.url, next);
    return next;
  };

  /** The sign-in for `url`, renewed when it is about to end; null without one. */
  const session = async (url: string): Promise<ControlPlaneSession | null> => {
    const base = controlPlaneBase(url);
    const kept = await options.store.read(base);
    if (!kept) return null;
    if (kept.expiresAt === undefined || kept.expiresAt - now() / 1000 > 60) return kept;
    return await renew(kept);
  };

  const state = async (url: string): Promise<ControlPlaneSignInState> => {
    const base = controlPlaneBase(url);
    const kept = await session(base);
    return {
      url: base,
      signedIn: kept !== null,
      email: kept?.email ?? null,
      person: kept?.person ?? null,
      ...(kept?.admin !== undefined ? { admin: kept.admin } : {}),
    };
  };

  return {
    session,
    state,
    /** What a sandbox request carries for `url`; null when not signed in there. */
    controlPlane: async (url: string): Promise<SandboxControlPlane | null> => {
      const kept = await session(url);
      return kept ? controlPlaneFromSession(kept) : null;
    },
    start: (url: string) => startControlPlaneSignIn(url, get, now),
    /** Waits for `pending` to be approved, keeps the sign-in, and says who it is. */
    finish: async (
      pending: PendingControlPlaneSignIn,
      signal?: AbortSignal,
    ): Promise<ControlPlaneSignInState> => {
      const signedIn = await finishControlPlaneSignIn(pending, {
        fetch: get,
        signal,
        now,
        sleep: options.sleep,
      });
      const me = await controlPlaneWhoami(controlPlaneFromSession(signedIn), get);
      const kept: ControlPlaneSession = {
        ...signedIn,
        ...(me?.email ? { email: me.email } : {}),
        ...(me?.person ? { person: me.person } : {}),
        ...(me?.admin !== undefined ? { admin: me.admin } : {}),
      };
      await options.store.write(pending.url, kept);
      return {
        url: pending.url,
        signedIn: true,
        email: kept.email ?? null,
        person: kept.person ?? null,
        ...(kept.admin !== undefined ? { admin: kept.admin } : {}),
      };
    },
    signOut: async (url: string): Promise<ControlPlaneSignInState> => {
      const base = controlPlaneBase(url);
      await options.store.write(base, null);
      return { url: base, signedIn: false, email: null, person: null };
    },
  };
}

export type ControlPlaneSignIns = ReturnType<typeof createControlPlaneSignIns>;
