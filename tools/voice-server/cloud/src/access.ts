/**
 * Access layer of gils-voice: every request passes `decide` first; anything not allowed is denied.
 * Read Actor, ROUTES, decide, then accessLine. A phone's jobs are keyed by the actor's device id
 * inside the Ledger, never by request input.
 */

/** Who is making the request. Built once per request in `index.ts`, never from request input. */
export type Actor =
  /**
   * A Gils host, proven by its gils-hosts bearer token (home `tools/hosts/token.mjs issue`), whose
   * SHA-256 is in the secret HOST_TOKEN_HASHES (`token.mjs sync-voice`, run by issue and revoke).
   * Every host may do every host action: they all hold fleet access to each other anyway, so a
   * finer role here would protect nothing. The token's `role` is logged, not checked.
   */
  | { readonly kind: "host"; readonly host: string; readonly role: string }
  /**
   * A phone, proven by the device token in its path (`/d/<token>/...`). Issued by a host via
   * `device.issue` (the host's voice service asks on behalf of a signed-in phone), valid 90 days,
   * ended by `device.revoke`. It reaches only its own jobs.
   */
  | { readonly kind: "device"; readonly deviceId: string }
  | { readonly kind: "anon" };

/** Which actor kind a route admits. `public` routes take anyone and must say why. */
type Admits = "host" | "device" | { readonly public: string };

/** Domain verbs, one per way in. Adding one without a route fails `test/access.test.ts`. */
export type Action =
  | "health.read"
  | "transcribe"
  | "budget.read"
  | "vocabulary.read"
  | "vocabulary.history"
  | "vocabulary.write"
  | "device.issue"
  | "device.list"
  | "device.revoke"
  | "analytics.forward"
  | "job.info"
  | "job.upload"
  | "job.read"
  | "job.ack"
  | "job.retry"
  | "job.claim";

export interface Route {
  readonly method: string;
  /** The route as logs show it, never the path itself (a phone's path carries its token). */
  readonly entry: string;
  /** Matched against the whole path (for devices: the part after `/d/<token>`). */
  readonly path: RegExp;
  readonly action: Action;
  readonly admits: Admits;
  /** Allowed calls are logged too: writes, grant changes, data leaving and admin reads. */
  readonly logAllow: boolean;
}

const route = (
  entry: string,
  path: RegExp,
  action: Action,
  admits: Admits,
  logAllow: boolean,
): Route => ({
  method: entry.slice(0, entry.indexOf(" ")),
  entry,
  path,
  action,
  admits,
  logAllow,
});

const JOB_ID = "([A-Za-z0-9_-]{1,128})";
const job = (suffix = "") => new RegExp(`^/v1/jobs/${JOB_ID}${suffix}$`);

/**
 * Every way into gils-voice. A path not listed here is a 404 (401 for a caller without a valid
 * token, so routes cannot be probed anonymously). Phones get no live preview and no `send` here:
 * the Worker only transcribes, the phone sends the words itself.
 */
export const ROUTES: ReadonlyArray<Route> = [
  route(
    "GET /health",
    /^\/health$/,
    "health.read",
    {
      public: "uptime check; answers { ok } and nothing else",
    },
    false,
  ),
  route("POST /v1/transcribe", /^\/v1\/transcribe$/, "transcribe", "host", true),
  route("GET /v1/budget", /^\/v1\/budget$/, "budget.read", "host", false),
  route("GET /v1/vocabulary", /^\/v1\/vocabulary$/, "vocabulary.read", "host", false),
  route(
    "GET /v1/vocabulary/:revision",
    /^\/v1\/vocabulary\/(history|[0-9]{1,9})$/,
    "vocabulary.history",
    "host",
    false,
  ),
  route("PUT /v1/vocabulary", /^\/v1\/vocabulary$/, "vocabulary.write", "host", true),
  route("POST /v1/devices", /^\/v1\/devices$/, "device.issue", "host", true),
  route("GET /v1/devices", /^\/v1\/devices$/, "device.list", "host", true),
  route(
    "DELETE /v1/devices/:id",
    /^\/v1\/devices\/([0-9a-f-]{36})$/,
    "device.revoke",
    "host",
    true,
  ),
  route(
    "POST /v1/analytics/:call",
    /^\/v1\/analytics\/(batch|beacon|delete)$/,
    "analytics.forward",
    "host",
    true,
  ),
];

/** The calls of a host's voice service a phone makes here, under `/d/<device token>`. */
export const DEVICE_ROUTES: ReadonlyArray<Route> = [
  route("GET /d/:token/v1/info", /^\/v1\/info$/, "job.info", "device", false),
  route("PUT /d/:token/v1/jobs/:id", job(), "job.upload", "device", true),
  route("GET /d/:token/v1/jobs/:id", job(), "job.read", "device", false),
  route("POST /d/:token/v1/jobs/:id/ack", job("/ack"), "job.ack", "device", true),
  route("POST /d/:token/v1/jobs/:id/retry", job("/retry"), "job.retry", "device", true),
  route("POST /d/:token/v1/jobs/:id/claim", job("/claim"), "job.claim", "device", false),
];

export interface Match {
  readonly route: Route;
  /** The route's one path parameter (job id, device id, analytics call, revision), if any. */
  readonly param: string | undefined;
}

export function matchRoute(
  routes: ReadonlyArray<Route>,
  method: string,
  path: string,
): Match | null {
  for (const route of routes) {
    if (route.method !== method) continue;
    const found = route.path.exec(path);
    if (found) return { route, param: found[1] };
  }
  return null;
}

export type Decision =
  | { readonly allow: true; readonly reason: string }
  | {
      readonly allow: false;
      readonly reason: "unauthenticated" | "no-route" | "wrong-actor";
      /** 401 makes a phone fetch a new token and a host notice a revoked one. */
      readonly status: 401 | 404;
    };

/** Deny by default: no route, no actor or the wrong kind of actor all end here. */
export function decide(actor: Actor, match: Match | null): Decision {
  if (match && typeof match.route.admits === "object") {
    return { allow: true, reason: `public: ${match.route.admits.public}` };
  }
  if (actor.kind === "anon") return { allow: false, reason: "unauthenticated", status: 401 };
  if (!match) return { allow: false, reason: "no-route", status: 404 };
  if (match.route.admits !== actor.kind)
    return { allow: false, reason: "wrong-actor", status: 404 };
  return {
    allow: true,
    reason:
      actor.kind === "host"
        ? `host token of ${actor.host} (role ${actor.role})`
        : `device token ${actor.deviceId}`,
  };
}

/** The shape every Gils app logs, so access lines can be searched together. Ids only. */
export interface AccessLine {
  readonly evt: "access";
  readonly app: "gils-voice";
  readonly entry: string;
  readonly action: Action | "none";
  readonly decision: "allow" | "deny";
  readonly reason: string;
  readonly actor: string;
  readonly resource: string;
}

const actorId = (actor: Actor): string =>
  actor.kind === "host"
    ? `system:host-${actor.host}`
    : actor.kind === "device"
      ? `link:${actor.deviceId}`
      : "anon";

const resourceOf = (match: Match | null, actor: Actor): string => {
  if (!match) return "none";
  const { action } = match.route;
  if (action.startsWith("job.")) {
    const owner = actor.kind === "device" ? actor.deviceId : "?";
    return match.param ? `job:${owner}/${match.param}` : `device:${owner}`;
  }
  if (action.startsWith("device.")) return match.param ? `device:${match.param}` : "devices";
  if (action.startsWith("vocabulary.")) return `vocabulary:${match.param ?? "current"}`;
  if (action === "analytics.forward") return `analytics:${match.param ?? "?"}`;
  return action === "transcribe" || action === "budget.read" ? "budget:today" : "service";
};

/**
 * The line for one decision, or null when it need not be logged (plain reads). The entry is the
 * route pattern, never the path itself: a phone's path carries its device token.
 */
export function accessLine(
  actor: Actor,
  match: Match | null,
  decision: Decision,
  method: string,
): AccessLine | null {
  if (decision.allow && !match?.route.logAllow) return null;
  return {
    evt: "access",
    app: "gils-voice",
    entry: match?.route.entry ?? `${method} (unknown)`,
    action: match?.route.action ?? "none",
    decision: decision.allow ? "allow" : "deny",
    reason: decision.reason,
    actor: actorId(actor),
    resource: resourceOf(match, actor),
  };
}

/**
 * A request that threw, logged as a deny with the actor as far as it was known (`anon` when the
 * credentials could not be checked yet). By error name only: messages may quote input.
 */
export const errorLine = (
  actor: Actor,
  match: Match | null,
  method: string,
  error: unknown,
): AccessLine => ({
  evt: "access",
  app: "gils-voice",
  entry: match?.route.entry ?? `${method} (unknown)`,
  action: match?.route.action ?? "none",
  decision: "deny",
  reason: `error: ${error instanceof Error ? error.name : typeof error}`,
  actor: actorId(actor),
  resource: resourceOf(match, actor),
});
