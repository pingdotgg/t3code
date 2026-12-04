// A Clerk-signed-in client gets the same Identity on every device, since
// Spacetime derives it from the token's (iss, sub). Linking is authorized by
// the one-time code, not by who the caller is.
import { sha256 } from "@noble/hashes/sha2";
import { utf8ToBytes } from "@noble/hashes/utils";
import { t, Range, Router, SenderError, SyncResponse } from "spacetimedb/server";
import { Identity, ScheduleAt, Timestamp } from "spacetimedb";

import {
  androidCardData,
  fitFcmData,
  liveActivityPayload,
  makeAggregate,
  needsAttention,
  planCard,
  sentCardExpiresAtMs,
  STATUS,
  TERMINAL_PHASES,
  type ActivityState,
  type Phase,
} from "./cards.ts";
import {
  deprovisionTunnel,
  isDnsName,
  normalizeDomain,
  provisionTunnel,
  RateLimited,
  releaseTunnel,
  slug,
  tunnelNames,
} from "./cloudflare.ts";
import { ecPrivateKey, rsaPrivateKey } from "./jwt.ts";
import { identityHexFromClaims, verifyClaim } from "./legacy.ts";
import { isAuthorizedParty, isCurrentSession } from "./session.ts";
import {
  clerkPrimaryEmail,
  getLink,
  linkUrl,
  tunnelCap,
  tunnelCapRefusal,
  unlink,
  type Plan,
  type T3ChatConfig,
  type T3ChatLink,
} from "./t3chat.ts";
import { verifySvix } from "./svix.ts";
import {
  DEVICE_LIMIT_PER_MINUTE,
  EAS_PROJECT_ID,
  GLOBAL_LIMIT_PER_MINUTE,
  ingest,
  MAP_LOADS_PER_MINUTE,
  type ObserveSignal,
  type TelemetryConfig,
} from "./telemetry.ts";
import {
  ENDPOINT_KEY,
  HOOK_MAX_BODY_BYTES,
  HOOK_METHODS,
  HOOK_RETENTION_MICROS,
  heldHeaders,
  heldRoomFor,
  parseHookTarget,
  takeRateSlot,
} from "./hooks.ts";
import {
  alertApns,
  alertFcmData,
  alertIsFresh,
  alerts,
  androidRecipient,
  cardAlert,
  deliveryAlert,
  groupKeys,
  sendApns,
  sendFcm,
  type PushResult,
} from "./push.ts";
import { deletedUserEmail, sendDeletionNotice, type NoticeConfig } from "./notice.ts";
import spacetime, {
  deletion_notice,
  forget_job,
  linkedEnvironments,
  push_card_job,
  push_delivery,
  sweep_job,
  t3chat_unlink_job,
  tunnel_job,
  tunnelReady,
  type ActivityRow,
  type ConnectRequestRow,
  type Ctx,
  type EnvironmentRow,
  type Env,
  type PushDevice,
  type TunnelRow,
} from "./schema.ts";

import {
  afterUnlink,
  deleteAccount,
  dropDevice,
  ownersOf,
  scheduleTunnelJob,
  wantTunnel,
} from "./unlink.ts";

export { default } from "./schema.ts";
export * from "./views.ts";

const LINK_CODE_TTL_MICROS = 10n * 60n * 1_000_000n;
// Caps on what one caller can make the module store.
const MAX_LINKS_PER_ENVIRONMENT = 50;
const MAX_THREADS_PER_ENVIRONMENT = 500;
const MAX_PUSH_DEVICES_PER_OWNER = 10;

// Plain strings, not t.enum: client codegen would rename the variants
// (WaitingForApproval), and these must match RelayAgentAwarenessPhase.
const PHASES: ReadonlySet<string> = new Set(Object.keys(STATUS));

// Mirrors RelayAgentActivityState in packages/contracts/src/relay.ts.
const AgentActivityInput = t.object("AgentActivityInput", {
  project_title: t.string(),
  thread_title: t.string(),
  phase: t.string(),
  headline: t.string(),
  detail: t.option(t.string()),
  model_title: t.string(),
  deep_link: t.string(),
  // When the thread last changed on the environment, which a stale completion
  // is judged by.
  updated_at: t.timestamp(),
});

const ThreadActivityInput = t.object("ThreadActivityInput", {
  thread_id: t.string(),
  state: AgentActivityInput,
});

function text(value: string, max: number, field: string) {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) throw new SenderError(`invalid ${field}`);
  return trimmed;
}

function optionalText(value: string, max: number, field: string) {
  return value.trim() ? text(value, max, field) : "";
}

function linkedEnvironment(ctx: Ctx) {
  const env = ctx.db.environment.identity.find(ctx.sender);
  if (!env || ctx.db.environment_link.environment.filter(env.identity).next().done) {
    throw new SenderError("environment is not linked");
  }
  return env;
}

function activityKey(env: EnvironmentRow, threadId: string) {
  return `${env.identity.toHexString()}/${threadId}`;
}

function activityRow(
  ctx: Ctx,
  env: EnvironmentRow,
  threadId: string,
  state: typeof AgentActivityInput.type,
) {
  if (!PHASES.has(state.phase)) throw new SenderError("invalid phase");
  return {
    key: activityKey(env, threadId),
    environment: env.identity,
    thread_id: threadId,
    project_title: text(state.project_title, 200, "project_title"),
    thread_title: text(state.thread_title, 500, "thread_title"),
    phase: state.phase,
    headline: text(state.headline, 500, "headline"),
    detail: state.detail === undefined ? undefined : text(state.detail, 2000, "detail"),
    model_title: text(state.model_title, 200, "model_title"),
    deep_link: text(state.deep_link, 2048, "deep_link"),
    // The thread's own time, so a replay doesn't pass old completions off as
    // new, but never ahead of this clock.
    updated_at:
      state.updated_at.microsSinceUnixEpoch < ctx.timestamp.microsSinceUnixEpoch
        ? state.updated_at
        : ctx.timestamp,
  };
}

function trackConnection(ctx: Ctx, env: EnvironmentRow) {
  if (!ctx.connectionId) return;
  if (!ctx.db.environment_connection.connection_id.find(ctx.connectionId)) {
    ctx.db.environment_connection.insert({
      connection_id: ctx.connectionId,
      environment: env.identity,
    });
  }
  if (!env.online) {
    ctx.db.environment.identity.update({ ...env, online: true, last_seen_at: ctx.timestamp });
  }
}

// Upserts the caller's environment row, as `offer_link` and
// `register_environment` describe it.
function upsertEnvironment(ctx: Ctx, args: { environment_id: string; label: string }) {
  const fields = {
    environment_id: text(args.environment_id, 191, "environment_id"),
    label: text(args.label, 200, "label"),
  };
  const existing = ctx.db.environment.identity.find(ctx.sender);
  const env = existing
    ? ctx.db.environment.identity.update({ ...existing, ...fields })
    : ctx.db.environment.insert({
        identity: ctx.sender,
        ...fields,
        online: false,
        last_seen_at: ctx.timestamp,
      });
  trackConnection(ctx, env);
  return env;
}

// One link per session: a signed-in user's devices share an identity, and
// revoking one device's session must leave the others linked. A remote offer
// upgrades a view-only link from the same session.
function addLink(
  ctx: Ctx,
  owner: Identity,
  env: Identity,
  offer: { session: string; remote: boolean },
) {
  const existing = Array.from(ctx.db.environment_link.owner.filter(owner)).find(
    (link) => link.environment.equals(env) && link.session === offer.session,
  );
  if (!existing) {
    const links = Array.from(ctx.db.environment_link.environment.filter(env)).length;
    if (links >= MAX_LINKS_PER_ENVIRONMENT) {
      throw new SenderError(
        `This machine already has its maximum of ${MAX_LINKS_PER_ENVIRONMENT} links. Unlink it somewhere first.`,
      );
    }
    ctx.db.environment_link.insert({
      id: 0n,
      owner,
      environment: env,
      created_at: ctx.timestamp,
      session: offer.session,
      remote: offer.remote,
    });
  } else if (offer.remote && !existing.remote) {
    ctx.db.environment_link.id.update({ ...existing, remote: true });
  }
  queueCards(ctx, owner);
}

// Queues an alert for every phone of every account linked to the environment
// when a thread enters a phase that alerts.
function queueAlerts(ctx: Ctx, env: EnvironmentRow, activity: ActivityRow) {
  if (!alerts(activity.phase)) return;
  const kind = needsAttention(activity.phase) ? "attention" : "finished";
  for (const owner of ownersOf(ctx, env.identity)) {
    for (const device of ctx.db.push_device.owner.filter(owner)) {
      if (!device.push_token || !pushesOn(ctx.env, device.platform)) continue;
      if (alertsRideCard(ctx, device)) continue;
      // Each queues its own first attempt: updating one would restart its
      // wait. Whichever runs first takes the rest (`deliver_push`).
      const queued = Array.from(ctx.db.push_delivery.device_key.filter(device.key)).some(
        (delivery) =>
          delivery.attempt === 1 &&
          delivery.kind === kind &&
          delivery.activity_keys.includes(activity.key),
      );
      if (queued) continue;
      ctx.db.push_delivery.insert({
        scheduled_id: 0n,
        scheduled_at: ScheduleAt.interval(ALERT_GROUP_WINDOW_MICROS),
        device_key: device.key,
        push_token: device.push_token,
        attempt: 1,
        kind,
        activity_keys: [activity.key],
        alert_id: "",
      });
    }
  }
}

// An iPhone showing a Live Activity gets its alerts inside the card's update,
// which wakes the screen and expands the Dynamic Island.
const alertsRideCard = (ctx: Ctx, device: PushDevice) =>
  device.platform === "ios" &&
  device.live_activities_enabled &&
  !!ctx.db.push_card.device_key.find(device.key)?.activity_token;

// Every thread of every environment the account linked, the input to its card.
function activityStates(ctx: Ctx, owner: Identity) {
  const states: ActivityState[] = [];
  for (const env of linkedEnvironments(ctx, owner)) {
    for (const row of ctx.db.agent_activity.environment.filter(env.identity)) {
      states.push({
        environmentId: env.environment_id,
        threadId: row.thread_id,
        projectTitle: row.project_title,
        threadTitle: row.thread_title,
        modelTitle: row.model_title,
        phase: row.phase as Phase,
        updatedAt: row.updated_at.toDate().toISOString(),
        deepLink: row.deep_link,
      });
    }
  }
  return states;
}

const millis = (timestamp: Timestamp) => Number(timestamp.toMillis());

// Keeps one pending card job per device, due no later than `at`.
function scheduleCard(ctx: Ctx, deviceKey: string, at: bigint, attempt = 1) {
  const pending = ctx.db.push_card_job.device_key.find(deviceKey);
  if (pending) {
    const due = pending.scheduled_at.tag === "Time" ? pending.scheduled_at.value : null;
    if (due && due.microsSinceUnixEpoch <= at) return;
    ctx.db.push_card_job.scheduled_id.delete(pending.scheduled_id);
  }
  ctx.db.push_card_job.insert({
    scheduled_id: 0n,
    scheduled_at: ScheduleAt.time(at),
    device_key: deviceKey,
    attempt,
  });
}

// Queues a card update for a phone that shows one. A `routine` change (a
// thread republished in the same phase) leaves a pending job alone, even one
// waiting out the throttle; any other change runs one now.
function queueCard(ctx: Ctx, device: PushDevice, routine = false) {
  const ios = device.platform === "ios";
  if (!pushesOn(ctx.env, device.platform)) return;
  const shown = ios
    ? ctx.db.push_card.device_key.find(device.key)?.activity_token
    : device.live_activities_enabled && device.push_token;
  if (!shown) return;
  if (routine && ctx.db.push_card_job.device_key.find(device.key)) return;
  scheduleCard(ctx, device.key, ctx.timestamp.microsSinceUnixEpoch);
}

function queueCards(ctx: Ctx, owner: Identity, routine = false) {
  for (const device of ctx.db.push_device.owner.filter(owner)) queueCard(ctx, device, routine);
}

const pushDevicesWith = (ctx: Ctx, pushToken: string) =>
  Array.from(ctx.db.push_device.push_token.filter(pushToken));

const T3CHAT_UNLINK_RETRY_MICROS = 5n * 60n * 1_000_000n;
const NOTICE_RETRY_MICROS = 5n * 60n * 1_000_000n;
// A notice that keeps failing (a dead address, say) stops being retried after this.
const NOTICE_GIVE_UP_MICROS = 24n * 60n * 60n * 1_000_000n;

// The provider says the phone's push token is dead. The phone stays registered
// (an iPhone keeps its Live Activity) until it registers a new token.
function clearPushToken(ctx: Ctx, device: PushDevice) {
  ctx.db.push_device.key.update({ ...device, push_token: "" });
}

// Five retries 30 s apart ride out a short APNs or FCM outage.
const MAX_PUSH_ATTEMPTS = 6;
const ALERT_GROUP_WINDOW_MICROS = 1_500_000n;
const PUSH_RETRY_DELAY_MICROS = 30n * 1_000_000n;
// Longer than one send's worst case: two OAuth token requests and two push
// requests, 10 s each. A crashed card send holds the card this long at most,
// and a crashed alert send runs again this long after it started, or after a
// restart.
const PUSH_LEASE_MICROS = 60n * 1_000_000n;

// Transport errors, 429s and 5xxs are worth another attempt.
const retryable = (result: PushResult, attempt: number) =>
  !result.dead &&
  (result.status === 0 || result.status === 429 || result.status >= 500) &&
  attempt < MAX_PUSH_ATTEMPTS;

// Failed send attempts go to the module log (`spacetime logs`), naming the
// owner by a prefix of its identity (the device id is the phone's install id).
// `kind` is "alert", "card" or "card_end"; status 0 means no response arrived.
const logPush = (
  device: PushDevice,
  token: string,
  attempt: number,
  result: PushResult,
  kind: string,
) => {
  if (result.status >= 200 && result.status < 300) return;
  console.warn(
    `push ${kind} ${device.owner.toHexString().slice(0, 16)} ${device.platform} token …${token.slice(-8)} attempt ${attempt}: ${result.status} ${result.reason.slice(0, 500)}`,
  );
};

// Holding the CSPRNG `code` is the environment's consent to be linked.
// `remote` codes also grant T3 Connect access, so the environment offers them
// only to callers allowed to turn remote access on.
export const offer_link = spacetime.reducer(
  {
    environment_id: t.string(),
    label: t.string(),
    code: t.string(),
    session: t.string(),
    remote: t.bool(),
  },
  (ctx, args) => {
    const code = text(args.code, 128, "code");
    if (code.length < 32) throw new SenderError("invalid code");
    const session = optionalText(args.session, 128, "session");
    upsertEnvironment(ctx, args);

    ctx.db.pending_link.environment.delete(ctx.sender);
    ctx.db.pending_link.insert({
      environment: ctx.sender,
      code,
      expires_at: new Timestamp(ctx.timestamp.microsSinceUnixEpoch + LINK_CODE_TTL_MICROS),
      session,
      remote: args.remote,
    });
  },
);

// Drops the links the environment's revoked session created, like
// `unlink_environment`.
export const revoke_session_links = spacetime.reducer({ session: t.string() }, (ctx, args) => {
  const env = ctx.db.environment.identity.find(ctx.sender);
  if (!env) throw new SenderError("unknown environment");
  const session = text(args.session, 128, "session");
  const owners: Identity[] = [];
  for (const link of ctx.db.environment_link.environment.filter(env.identity)) {
    if (link.session !== session) continue;
    ctx.db.environment_link.id.delete(link.id);
    owners.push(link.owner);
  }
  afterUnlink(ctx, env.identity);
  for (const owner of owners) queueCards(ctx, owner);
});

// Drops every link to the environment, like the last `unlink_environment`.
export const forget_links = spacetime.reducer((ctx) => {
  const owners = Array.from(ownersOf(ctx, ctx.sender));
  ctx.db.environment_link.environment.delete(ctx.sender);
  afterUnlink(ctx, ctx.sender);
  for (const owner of owners) queueCards(ctx, owner);
});

// The server calls this on every connect: which environment it is, and its label.
export const register_environment = spacetime.reducer(
  { environment_id: t.string(), label: t.string() },
  (ctx, args) => {
    upsertEnvironment(ctx, args);
  },
);

// The server calls this on every connect and whenever its tunnel connector
// connects or drops, so clients see reachability live instead of probing.
export const report_status = spacetime.reducer(
  { descriptor: t.string(), tunnel_connected: t.bool() },
  (ctx, args) => {
    if (!ctx.db.environment.identity.find(ctx.sender)) {
      throw new SenderError("environment is not registered");
    }
    const descriptor = text(args.descriptor, 4096, "descriptor");
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(descriptor);
    } catch {}
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new SenderError("invalid descriptor");
    }
    const row = {
      environment: ctx.sender,
      descriptor,
      tunnel_connected: args.tunnel_connected,
      updated_at: ctx.timestamp,
    };
    if (ctx.db.environment_status.environment.find(ctx.sender)) {
      ctx.db.environment_status.environment.update(row);
    } else {
      ctx.db.environment_status.insert(row);
    }
  },
);

// Longer than any token of an ended session passes the session check.
const ENDED_SESSION_RETENTION_MICROS = 10n * 60n * 1_000_000n;
const CONNECT_REQUEST_TTL_MICROS = 60n * 1_000_000n;
// Open requests per account and per machine. Devices drop answered ones at
// once and unanswered ones expire, so this only binds a burst.
const MAX_OPEN_CONNECT_REQUESTS = 20;

// Identity comes from (iss, sub) alone, so any token Clerk signs for the user
// (another OAuth app, a JWT template) carries it: hence the party and ended-
// session checks. Only `request_connect` also dates the token, since Live
// agents panels call the others on a long-open connection.
function requireAccount(ctx: Ctx, refusal: string, anonymous: boolean) {
  const jwt = ctx.senderAuth.jwt;
  const issuer = clerkIssuer(ctx.env);
  if (!issuer) return null;
  if (jwt?.issuer !== issuer) {
    if (anonymous) return null;
    throw new SenderError(refusal);
  }
  if (refusedClerkToken(ctx)) throw new SenderError(refusal);
  return jwt.subject;
}

// Whether the caller holds a token from CLERK_ISSUER that may not act as the
// account: one for a party CLERK_AUTHORIZED_PARTIES doesn't list, from a
// session the webhook ended, or of a user Clerk deleted.
function refusedClerkToken(ctx: Ctx) {
  const jwt = ctx.senderAuth.jwt;
  const issuer = clerkIssuer(ctx.env);
  if (!issuer || jwt?.issuer !== issuer) return false;
  const sid = jwt.fullPayload["sid"];
  return (
    !isAuthorizedParty(jwt.fullPayload, ctx.env.CLERK_AUTHORIZED_PARTIES) ||
    (typeof sid === "string" && !!ctx.db.ended_session.sid.find(sid)) ||
    !!ctx.db.deleted_account.subject.find(jwt.subject)
  );
}

// The caller's Clerk subject, if it may ask for a connect credential now.
function requireCurrentSession(ctx: Ctx) {
  const refusal = "sign in again to connect";
  const subject = requireAccount(ctx, refusal, false);
  const jwt = ctx.senderAuth.jwt;
  const issuer = clerkIssuer(ctx.env);
  if (
    !subject ||
    !jwt ||
    !issuer ||
    !isCurrentSession(jwt.fullPayload, issuer, ctx.timestamp.microsSinceUnixEpoch) ||
    !ctx.db.account.identity.find(ctx.sender)
  ) {
    throw new SenderError(refusal);
  }
  return subject;
}

const linkedForConnect = (ctx: Ctx, owner: Identity, machine: Identity) =>
  Array.from(ctx.db.environment_link.owner.filter(owner)).some(
    (link) => link.remote && link.environment.equals(machine),
  );

const openRequests = (ctx: Ctx, rows: Iterable<ConnectRequestRow>) => {
  let open = 0;
  for (const row of rows) {
    if (row.expires_at.microsSinceUnixEpoch > ctx.timestamp.microsSinceUnixEpoch) open++;
  }
  return open;
};

// A device asks a machine it may reach through T3 Connect for a credential.
export const request_connect = spacetime.reducer(
  { machine: t.identity(), nonce: t.string(), thumbprint: t.string() },
  (ctx, args) => {
    const subject = requireCurrentSession(ctx);
    const nonce = text(args.nonce, 64, "nonce");
    // A base64url SHA-256 JWK thumbprint.
    if (!/^[A-Za-z0-9_-]{43}$/.test(args.thumbprint)) throw new SenderError("invalid thumbprint");
    if (!linkedForConnect(ctx, ctx.sender, args.machine)) {
      throw new SenderError("not linked for T3 Connect");
    }
    const env = ctx.db.environment.identity.find(args.machine);
    const row = ctx.db.tunnel.environment.find(args.machine);
    if (!env?.online || !row) throw new SenderError("machine is offline");
    if (!tunnelReady(row)) {
      throw new SenderError("Remote access is still starting on this machine. Try again shortly.");
    }
    if (
      openRequests(ctx, ctx.db.connect_request.requester.filter(ctx.sender)) >=
        MAX_OPEN_CONNECT_REQUESTS ||
      openRequests(ctx, ctx.db.connect_request.machine.filter(args.machine)) >=
        MAX_OPEN_CONNECT_REQUESTS
    ) {
      throw new SenderError("too many connect requests; try again shortly");
    }
    ctx.db.connect_request.insert({
      id: 0n,
      machine: args.machine,
      requester: ctx.sender,
      subject,
      nonce,
      thumbprint: args.thumbprint,
      expires_at: new Timestamp(ctx.timestamp.microsSinceUnixEpoch + CONNECT_REQUEST_TTL_MICROS),
      credential: "",
    });
  },
);

// Only the addressed machine answers, once, before the request expires, and
// only while the requester is still linked to it.
export const answer_connect = spacetime.reducer(
  { id: t.u64(), credential: t.string() },
  (ctx, args) => {
    const row = ctx.db.connect_request.id.find(args.id);
    if (
      !row ||
      !row.machine.equals(ctx.sender) ||
      row.credential ||
      row.expires_at.microsSinceUnixEpoch <= ctx.timestamp.microsSinceUnixEpoch ||
      !linkedForConnect(ctx, row.requester, row.machine)
    ) {
      throw new SenderError("no open connect request");
    }
    ctx.db.connect_request.id.update({
      ...row,
      credential: text(args.credential, 512, "credential"),
    });
  },
);

// The device drops its answer once read. An unanswered request stays until it
// expires, so dropping can't free room under the caps.
export const drop_connect_request = spacetime.reducer({ id: t.u64() }, (ctx, { id }) => {
  const row = ctx.db.connect_request.id.find(id);
  if (row?.credential && row.requester.equals(ctx.sender)) {
    ctx.db.connect_request.id.delete(id);
  }
});

// A departed environment's connector went with it; it reports again when back.
function clearTunnelConnected(ctx: Ctx, environment: Identity) {
  const status = ctx.db.environment_status.environment.find(environment);
  if (status?.tunnel_connected) {
    ctx.db.environment_status.environment.update({ ...status, tunnel_connected: false });
  }
}

const holdsTunnelSlot = (row: TunnelRow | null | undefined) =>
  !!row && row.want !== "gone" && row.want !== "off";

// The other environments `owner` holds a tunnel for through a remote link. A
// tunnel counts until its environment turns remote access off: one released by
// a shutdown comes back with the environment.
function heldTunnels(ctx: Ctx, owner: Identity, env: Identity) {
  const held = new Set<string>();
  for (const link of ctx.db.environment_link.owner.filter(owner)) {
    const row = ctx.db.tunnel.environment.find(link.environment);
    if (link.remote && holdsTunnelSlot(row) && !link.environment.equals(env)) {
      held.add(link.environment.toHexString());
    }
  }
  return held.size;
}

function accountTunnelCap(ctx: Ctx, subject: string, base: number) {
  return tunnelCap(
    base,
    ctx.db.tunnel_limit.subject.find(subject)?.max_tunnels,
    t3ChatConfig(ctx.env) ? ctx.db.t3chat_plan.subject.find(subject)?.plan : undefined,
  );
}

// Throws unless some account that may connect to the environment holds fewer
// tunnels than its cap, not counting this environment's own.
function requireTunnelRoom(ctx: Ctx, env: Identity, cap: number) {
  let limit: number | null = null;
  for (const owner of ownersOf(ctx, env, true)) {
    const account = ctx.db.account.identity.find(owner);
    if (!account) continue;
    limit = accountTunnelCap(ctx, account.subject, cap);
    if (heldTunnels(ctx, owner, env) < limit) return;
  }
  throw new SenderError(
    limit === null ? "Remote access needs a linked T3 Connect account." : tunnelCapRefusal(limit),
  );
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

// Asks for a tunnel to http://<origin_host>:<origin_port>, where the server
// listens on this machine. `my_tunnel` shows the connector token once it is ready.
export const request_tunnel = spacetime.reducer(
  { origin_port: t.u16(), origin_host: t.string() },
  (ctx, args) => {
    const env = linkedEnvironment(ctx);
    const config = cloudflareConfig(ctx.env);
    if (!config) throw new SenderError("tunnels are not configured");
    if (!(args.origin_port > 0)) throw new SenderError("invalid origin_port");
    if (!LOOPBACK_HOSTS.has(args.origin_host)) throw new SenderError("invalid origin_host");
    const existing = ctx.db.tunnel.environment.find(env.identity);
    // Environments ask on every reconnect. A ready tunnel to this origin needs
    // no Cloudflare calls; one that failed or is still provisioning runs again.
    const unchanged =
      existing?.want === "up" &&
      existing.origin_port === args.origin_port &&
      existing.origin_host === args.origin_host;
    if (unchanged && existing.ready && !existing.error) return;
    // A tunnel that still counts, such as one a shutdown released, keeps its
    // slot even under a since-lowered cap or a lapsed T3 Chat plan.
    if (!holdsTunnelSlot(existing)) {
      requireTunnelRoom(ctx, env.identity, config.max_tunnels_per_account);
    }
    const row =
      existing ??
      ctx.db.tunnel.insert({
        environment: env.identity,
        ...tunnelNames(config.namespace, config.base_domain, env.identity.toHexString()),
        origin_port: args.origin_port,
        origin_host: args.origin_host,
        want: "up",
        generation: 0n,
        tunnel_id: "",
        dns_record_id: "",
        connector_token: "",
        ready: false,
        error: "",
        busy_until: Timestamp.UNIX_EPOCH,
      });
    wantTunnel(ctx, row, {
      want: "up",
      origin_port: args.origin_port,
      origin_host: args.origin_host,
      ...(unchanged ? {} : { ready: false }),
    });
  },
);

// Deletes the tunnel, which stops its connector token, and keeps the hostname
// and DNS record for the next `request_tunnel`. Environments call it on
// shutdown (Cloudflare bills per tunnel), and with `off` when remote access is
// turned off, which a shutdown can't undo and which deletes the DNS record too.
export const release_tunnel = spacetime.reducer({ off: t.bool() }, (ctx, { off }) => {
  const row = ctx.db.tunnel.environment.find(ctx.sender);
  if (!row || row.want === "gone" || row.want === "off") return;
  wantTunnel(ctx, row, { want: off ? "off" : "released", ready: false, connector_token: "" });
});

const tooManyThreads = () =>
  new SenderError(
    `An environment can publish at most ${MAX_THREADS_PER_ENVIRONMENT} threads at a time.`,
  );

// `state: none` removes the thread.
export const publish_agent_activity = spacetime.reducer(
  { thread_id: t.string(), state: t.option(AgentActivityInput) },
  (ctx, { thread_id, state }) => {
    const env = linkedEnvironment(ctx);
    const threadId = text(thread_id, 512, "thread_id");
    if (!state) {
      ctx.db.agent_activity.key.delete(activityKey(env, threadId));
      for (const owner of ownersOf(ctx, env.identity)) queueCards(ctx, owner);
      return;
    }
    const row = activityRow(ctx, env, threadId, state);
    const previous = ctx.db.agent_activity.key.find(row.key);
    if (
      !previous &&
      Array.from(ctx.db.agent_activity.environment.filter(env.identity)).length >=
        MAX_THREADS_PER_ENVIRONMENT
    ) {
      throw tooManyThreads();
    }
    const saved = previous
      ? ctx.db.agent_activity.key.update(row)
      : ctx.db.agent_activity.insert(row);
    // Only here: `sync_agent_activity` replays state on reconnect.
    const fresh = alertIsFresh(
      saved.phase,
      saved.updated_at.microsSinceUnixEpoch,
      ctx.timestamp.microsSinceUnixEpoch,
    );
    if (previous?.phase !== saved.phase && fresh) queueAlerts(ctx, env, saved);
    const routine = previous?.phase === saved.phase;
    for (const owner of ownersOf(ctx, env.identity)) queueCards(ctx, owner, routine);
  },
);

// Replaces everything the environment published in one transaction, so a
// restarted environment clears threads that ended while it was down.
export const sync_agent_activity = spacetime.reducer(
  { threads: t.array(ThreadActivityInput) },
  (ctx, { threads }) => {
    const env = linkedEnvironment(ctx);
    if (threads.length > MAX_THREADS_PER_ENVIRONMENT) throw tooManyThreads();
    ctx.db.agent_activity.environment.delete(env.identity);
    for (const thread of threads) {
      const row = activityRow(ctx, env, text(thread.thread_id, 512, "thread_id"), thread.state);
      ctx.db.agent_activity.key.delete(row.key);
      ctx.db.agent_activity.insert(row);
    }
    for (const owner of ownersOf(ctx, env.identity)) queueCards(ctx, owner);
  },
);

// Views filter by identity alone, so a token the account reducers refuse is
// refused here before it can subscribe. Not dated: Live agents panels reconnect
// with the token they hold. A socket open when its session ends keeps its views.
export const on_connect = spacetime.clientConnected((ctx) => {
  if (refusedClerkToken(ctx)) throw new SenderError("sign in to T3 Connect again");
  const env = ctx.db.environment.identity.find(ctx.sender);
  if (env) trackConnection(ctx, env);
});

export const on_disconnect = spacetime.clientDisconnected((ctx) => {
  if (!ctx.connectionId) return;
  const conn = ctx.db.environment_connection.connection_id.find(ctx.connectionId);
  if (!conn) return;
  ctx.db.environment_connection.connection_id.delete(ctx.connectionId);
  const env = ctx.db.environment.identity.find(conn.environment);
  if (!env) return;
  const online = !ctx.db.environment_connection.environment.filter(env.identity).next().done;
  ctx.db.environment.identity.update({ ...env, online, last_seen_at: ctx.timestamp });
  if (!online) clearTunnelConnected(ctx, env.identity);
});

// Takes a live offer by its code; a code works once.
export const accept_link = spacetime.reducer({ code: t.string() }, (ctx, { code }) => {
  const offer = ctx.db.pending_link.code.find(code);
  if (!offer || offer.expires_at.microsSinceUnixEpoch <= ctx.timestamp.microsSinceUnixEpoch) {
    throw new SenderError("link code is invalid or expired");
  }
  ctx.db.pending_link.environment.delete(offer.environment);
  // A signed-in Clerk user is an account.
  const subject = requireAccount(ctx, "sign in to T3 Connect again to link this machine", true);
  const issuer = clerkIssuer(ctx.env);
  // One account per machine, so a machine that changes hands doesn't keep
  // showing its agents to the last account. Devices signed out still link.
  if (subject) {
    for (const owner of ownersOf(ctx, offer.environment)) {
      const other = ctx.db.account.identity.find(owner);
      if (other && !owner.equals(ctx.sender)) {
        throw new SenderError(
          "this machine is linked to a different T3 Connect account; unlink it there first",
        );
      }
    }
  }
  if (subject && issuer) {
    ctx.db.account.identity.delete(ctx.sender);
    ctx.db.account.insert({ identity: ctx.sender, issuer, subject });
  } else if (offer.remote && !offer.session) {
    // `t3 connect`'s offer exists to link an account; without one it would
    // succeed and leave a machine nobody can connect to.
    throw new SenderError("sign in to T3 Connect to link this machine");
  }
  addLink(ctx, ctx.sender, offer.environment, offer);
});

// Dropping the last link drops the environment's agents and tunnel; it must be
// linked again before it can publish.
export const unlink_environment = spacetime.reducer({ environment: t.identity() }, (ctx, args) => {
  requireAccount(ctx, "sign in to T3 Connect again to unlink this machine", true);
  let unlinked = false;
  for (const link of ctx.db.environment_link.owner.filter(ctx.sender)) {
    if (link.environment.equals(args.environment)) {
      ctx.db.environment_link.id.delete(link.id);
      unlinked = true;
    }
  }
  if (!unlinked) return;
  afterUnlink(ctx, args.environment);
  queueCards(ctx, ctx.sender);
});

const LegacyLinkInput = t.object("LegacyLinkInput", {
  public_key: t.string(), // the machine's raw Ed25519 public key, hex
  subject: t.string(), // the owner's Clerk user id
  remote: t.bool(),
});

const LegacyTunnelLimitInput = t.object("LegacyTunnelLimitInput", {
  subject: t.string(),
  max_tunnels: t.u32(),
});

const LegacyPhoneInput = t.object("LegacyPhoneInput", {
  subject: t.string(),
  device_id: t.string(),
  platform: t.string(),
  push_token: t.string(), // "" when the user had notifications off
  bundle_id: t.string(),
  aps_environment: t.string(),
  label: t.string(),
  live_activities_enabled: t.bool(),
  app_version: t.string(),
  os_version: t.string(),
});

// Called by MIGRATION_IMPORTER in batches; safe to repeat. A phone already
// registered here keeps its own row. `finished` lets machines claim.
export const import_legacy = spacetime.reducer(
  {
    links: t.array(LegacyLinkInput),
    phones: t.array(LegacyPhoneInput),
    tunnel_limits: t.array(LegacyTunnelLimitInput),
    finished: t.bool(),
  },
  (ctx, args) => {
    const importer = ctx.env.MIGRATION_IMPORTER?.trim().toLowerCase().replace(/^0x/, "");
    if (!importer || importer !== ctx.sender.toHexString()) {
      throw new SenderError("not the migration importer");
    }
    const issuer = clerkIssuer(ctx.env);
    if (!issuer) throw new SenderError("CLERK_ISSUER is not set");
    const accountOf = (subject: string) => {
      const identity = Identity.fromString(identityHexFromClaims(issuer, subject));
      if (!ctx.db.account.identity.find(identity)) {
        ctx.db.account.insert({ identity, issuer, subject });
      }
      return identity;
    };
    // An export taken before Clerk deleted a user must not bring them back.
    const deleted = (subject: string) => !!ctx.db.deleted_account.subject.find(subject);
    for (const link of args.links) {
      if (deleted(link.subject)) continue;
      const publicKey = link.public_key.toLowerCase();
      if (ctx.db.legacy_claimed.public_key.find(publicKey)) continue;
      const owner = accountOf(link.subject);
      const same = Array.from(ctx.db.legacy_link.public_key.filter(publicKey)).find((row) =>
        row.owner.equals(owner),
      );
      if (same) ctx.db.legacy_link.id.update({ ...same, remote: link.remote });
      else ctx.db.legacy_link.insert({ id: 0n, public_key: publicKey, owner, remote: link.remote });
    }
    for (const phone of args.phones) {
      if (deleted(phone.subject)) continue;
      const owner = accountOf(phone.subject);
      const key = `${owner.toHexString()}/${phone.device_id}`;
      if (
        ctx.db.push_device.key.find(key) ||
        (phone.push_token && pushDevicesWith(ctx, phone.push_token).length > 0) ||
        Array.from(ctx.db.push_device.owner.filter(owner)).length >= MAX_PUSH_DEVICES_PER_OWNER
      ) {
        continue;
      }
      ctx.db.push_device.insert({
        key,
        owner,
        device_id: phone.device_id,
        account_id: phone.subject,
        platform: phone.platform,
        push_token: phone.push_token,
        bundle_id: phone.bundle_id,
        aps_environment: phone.aps_environment,
        label: phone.label,
        updated_at: ctx.timestamp,
        live_activities_enabled: phone.live_activities_enabled,
        app_version: phone.app_version,
        os_version: phone.os_version,
      });
    }
    for (const limit of args.tunnel_limits) {
      if (deleted(limit.subject)) continue;
      ctx.db.tunnel_limit.subject.delete(limit.subject);
      ctx.db.tunnel_limit.insert(limit);
    }
    if (args.finished && !ctx.db.legacy_import.id.find(0)) {
      ctx.db.legacy_import.insert({ id: 0, finished_at: ctx.timestamp });
    }
  },
);

// A machine from the Worker relay takes over its old links, proving with the
// key they were made with that it is that machine. Before the export finished
// "nothing to claim" can't be told from "not imported yet", so it refuses and
// the machine asks again later.
export const claim_legacy = spacetime.reducer(
  { public_key: t.string(), signature: t.string() },
  (ctx, args) => {
    if (!ctx.db.legacy_import.id.find(0)) {
      throw new SenderError("T3 Connect is still moving from the old relay. Try again shortly.");
    }
    if (!ctx.db.environment.identity.find(ctx.sender)) {
      throw new SenderError("register this environment first");
    }
    const publicKey = args.public_key.toLowerCase();
    if (!verifyClaim(publicKey, args.signature, ctx.sender.toHexString())) {
      throw new SenderError("invalid claim");
    }
    const rows = Array.from(ctx.db.legacy_link.public_key.filter(publicKey));
    for (const row of rows) {
      addLink(ctx, row.owner, ctx.sender, { session: "", remote: row.remote });
      ctx.db.legacy_link.id.delete(row.id);
    }
    if (rows.length > 0 && !ctx.db.legacy_claimed.public_key.find(publicKey)) {
      ctx.db.legacy_claimed.insert({ public_key: publicKey });
    }
  },
);

export const init = spacetime.init((ctx) => {
  ctx.db.sweep_job.insert({
    scheduled_id: 0n,
    scheduled_at: ScheduleAt.interval(SWEEP_INTERVAL_MICROS),
  });
  ctx.db.forget_job.insert({
    scheduled_id: 0n,
    scheduled_at: ScheduleAt.interval(FORGET_INTERVAL_MICROS),
  });
});

const APS_ENVIRONMENTS = new Set(["production", "sandbox"]);

// With Clerk configured, phones register signed in to T3 Connect, as the app
// always does, so anonymous identities can't pile up push rows.
const requirePushAccount = (ctx: Ctx) =>
  requireAccount(ctx, "sign in to T3 Connect to get notifications", false);

// Registering a token takes it from any other row, so a phone that switches
// accounts stops getting the old account's pushes. Each registration resends
// the Android card, which clears one whose last push was lost.
export const register_push_device = spacetime.reducer(
  {
    device_id: t.string(),
    account_id: t.string(),
    platform: t.string(),
    push_token: t.string(),
    bundle_id: t.string(),
    aps_environment: t.string(),
    label: t.string(),
    live_activities_enabled: t.bool(),
    app_version: t.string(),
    os_version: t.string(),
  },
  (ctx, args) => {
    requirePushAccount(ctx);
    if (args.platform !== "ios" && args.platform !== "android") {
      throw new SenderError("invalid platform");
    }
    if (args.aps_environment && !APS_ENVIRONMENTS.has(args.aps_environment)) {
      throw new SenderError("invalid aps_environment");
    }
    // Sent as the apns-topic header or FCM restricted_package_name.
    const bundleId = optionalText(args.bundle_id, 255, "bundle_id");
    if (!/^[\w.-]*$/.test(bundleId)) throw new SenderError("invalid bundle_id");
    const deviceId = text(args.device_id, 128, "device_id");
    const row = {
      key: `${ctx.sender.toHexString()}/${deviceId}`,
      owner: ctx.sender,
      device_id: deviceId,
      account_id: text(args.account_id, 191, "account_id"),
      platform: args.platform,
      push_token: optionalText(args.push_token, 1024, "push_token"),
      bundle_id: bundleId,
      aps_environment: args.aps_environment,
      label: optionalText(args.label, 200, "label"),
      updated_at: ctx.timestamp,
      live_activities_enabled: args.live_activities_enabled,
      app_version: optionalText(args.app_version, 32, "app_version"),
      os_version: optionalText(args.os_version, 32, "os_version"),
    };
    // A token belongs to one install, so another device holding it is stale.
    for (const other of row.push_token ? pushDevicesWith(ctx, row.push_token) : []) {
      if (other.key !== row.key) dropDevice(ctx, other.key);
    }
    const others = Array.from(ctx.db.push_device.owner.filter(ctx.sender))
      .filter((other) => other.key !== row.key)
      .sort((a, b) =>
        Number(a.updated_at.microsSinceUnixEpoch - b.updated_at.microsSinceUnixEpoch),
      );
    const excess = others.length - (MAX_PUSH_DEVICES_PER_OWNER - 1);
    for (const other of others.slice(0, Math.max(0, excess))) dropDevice(ctx, other.key);
    ctx.db.push_device.key.delete(row.key);
    const device = ctx.db.push_device.insert(row);
    if (device.platform === "android") ctx.db.push_card.device_key.delete(device.key);
    queueCard(ctx, device);
  },
);

// The app started a Live Activity on this iPhone. Its token takes the card
// over from any earlier one, and the card updates right away.
export const register_live_activity = spacetime.reducer(
  { device_id: t.string(), activity_push_token: t.string() },
  (ctx, args) => {
    requirePushAccount(ctx);
    const key = `${ctx.sender.toHexString()}/${args.device_id.trim()}`;
    const device = ctx.db.push_device.key.find(key);
    if (device?.platform !== "ios") throw new SenderError("unknown device");
    const token = text(args.activity_push_token, 1024, "activity_push_token");
    // The app registers again on every foreground. Restamping the same
    // activity would restart its arming grace and hold back an end it is owed.
    const existing = ctx.db.push_card.device_key.find(key);
    const armedAt = existing?.activity_token === token ? existing.armed_at : ctx.timestamp;
    for (const card of ctx.db.push_card.activity_token.filter(token)) {
      ctx.db.push_card.device_key.delete(card.device_key);
    }
    ctx.db.push_card.device_key.delete(key);
    ctx.db.push_card.insert({
      device_key: key,
      activity_token: token,
      armed_at: armedAt,
      sent: "",
      sent_at: Timestamp.UNIX_EPOCH,
      busy_until: Timestamp.UNIX_EPOCH,
    });
    queueCard(ctx, device);
  },
);

// Whoever holds a phone's push token, or one of its Live Activity tokens, can
// stop its pushes. A phone that signed out has no account identity left to
// unregister with, only its tokens.
export const unregister_push_token = spacetime.reducer(
  { push_token: t.string() },
  (ctx, { push_token }) => {
    const token = push_token.trim();
    if (!token) return;
    for (const device of pushDevicesWith(ctx, token)) dropDevice(ctx, device.key);
    for (const card of Array.from(ctx.db.push_card.activity_token.filter(token))) {
      dropDevice(ctx, card.device_key);
    }
  },
);

// Whoever holds a phone's install id can remove its registrations, like its
// tokens: a phone that signed out has only those left.
export const unregister_device = spacetime.reducer({ device_id: t.string() }, (ctx, args) => {
  const deviceId = args.device_id.trim();
  if (!deviceId) return;
  for (const device of Array.from(ctx.db.push_device.device_id.filter(deviceId))) {
    dropDevice(ctx, device.key);
  }
});

// A required operator setting. Settings are the operator's, not the caller's,
// so a bad one throws a plain Error, which the config parsers log.
function setting(value: unknown, max: number, field: string) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || trimmed.length > max) throw new Error(`invalid ${field}`);
  return trimmed;
}

// iPhone push settings, or null while APNS_PRIVATE_KEY is unset.
function apnsCredentials(env: Env) {
  const privateKey = env.APNS_PRIVATE_KEY?.trim();
  if (!privateKey) return null;
  try {
    ecPrivateKey(privateKey);
  } catch {
    throw new Error("invalid APNS_PRIVATE_KEY");
  }
  return {
    apns_team_id: setting(env.APNS_TEAM_ID, 64, "APNS_TEAM_ID"),
    apns_key_id: setting(env.APNS_KEY_ID, 64, "APNS_KEY_ID"),
    apns_private_key: privateKey,
    apns_bundle_id: setting(env.APNS_BUNDLE_ID, 255, "APNS_BUNDLE_ID"),
    apns_environment: env.APNS_ENVIRONMENT ?? "production",
  };
}
export type ApnsConfig = NonNullable<ReturnType<typeof apnsCredentials>>;

// Android push settings, or null while FCM_SERVICE_ACCOUNT is unset.
function fcmCredentials(env: Env) {
  const serviceAccountJson = env.FCM_SERVICE_ACCOUNT?.trim();
  if (!serviceAccountJson) return null;
  let account: Record<string, string>;
  try {
    account = JSON.parse(serviceAccountJson);
    rsaPrivateKey(account.private_key);
  } catch {
    throw new Error("invalid FCM_SERVICE_ACCOUNT");
  }
  return {
    fcm_project_id: setting(account.project_id, 200, "FCM_SERVICE_ACCOUNT project_id"),
    fcm_client_email: setting(account.client_email, 320, "FCM_SERVICE_ACCOUNT client_email"),
    fcm_private_key: account.private_key,
  };
}
export type FcmConfig = NonNullable<ReturnType<typeof fcmCredentials>>;

// Each platform's push credentials, null while its settings are unset or
// invalid. They parse separately, so a bad APNs value leaves Android pushes
// on; settings that fail their checks say why in the module log.
function pushConfig(env: Env) {
  const parse = <T>(platform: string, credentials: () => T) => {
    try {
      return credentials();
    } catch (error) {
      console.error(
        `${platform} push settings: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  };
  return {
    apns: parse("APNs", () => apnsCredentials(env)),
    fcm: parse("FCM", () => fcmCredentials(env)),
  };
}

// Whether a platform has push credentials, without parsing them: reducers
// queue pushes on every agent update, and the procedures that send check them.
const pushesOn = (env: Env, platform: string) =>
  Boolean(platform === "ios" ? env.APNS_PRIVATE_KEY : env.FCM_SERVICE_ACCOUNT);

// Managed tunnel settings, or null until all six are set and valid.
function cloudflareConfig(env: Env) {
  const token = env.CLOUDFLARE_API_TOKEN;
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const zone = env.CLOUDFLARE_ZONE_ID;
  const domain = env.TUNNEL_BASE_DOMAIN;
  const namespace = env.TUNNEL_NAMESPACE;
  const cap = env.TUNNELS_PER_ACCOUNT;
  if (!token || !account || !zone || !domain || !namespace || !cap) return null;
  try {
    const base_domain = normalizeDomain(domain);
    if (!isDnsName(base_domain)) throw new Error("invalid TUNNEL_BASE_DOMAIN");
    if (!slug(namespace)) throw new Error("invalid TUNNEL_NAMESPACE");
    if (!/^\d{1,4}$/.test(cap)) throw new Error("invalid TUNNELS_PER_ACCOUNT");
    return {
      api_token: setting(token, 512, "CLOUDFLARE_API_TOKEN"),
      account_id: cloudflareId(account, "CLOUDFLARE_ACCOUNT_ID"),
      zone_id: cloudflareId(zone, "CLOUDFLARE_ZONE_ID"),
      base_domain,
      namespace,
      max_tunnels_per_account: Number(cap),
    };
  } catch (error) {
    console.error(`tunnel settings: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

// Deletion notice settings, or null until DELETION_NOTICE_FROM and the
// Cloudflare account and token are set and valid.
function noticeConfig(env: Env): NoticeConfig | null {
  const from = env.DELETION_NOTICE_FROM?.trim();
  if (!from || !env.CLOUDFLARE_API_TOKEN || !env.CLOUDFLARE_ACCOUNT_ID) return null;
  try {
    if (!/^[^\s@<>]+@[^\s@<>]+$/.test(from)) throw new Error("invalid DELETION_NOTICE_FROM");
    return {
      from: setting(from, 320, "DELETION_NOTICE_FROM"),
      api_token: setting(env.CLOUDFLARE_API_TOKEN, 512, "CLOUDFLARE_API_TOKEN"),
      account_id: cloudflareId(env.CLOUDFLARE_ACCOUNT_ID, "CLOUDFLARE_ACCOUNT_ID"),
    };
  } catch (error) {
    console.error(
      `deletion notice settings: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

// T3 Chat settings, or null until T3CHAT_LINK_SECRET is set and they're valid.
function t3ChatConfig(env: Env): T3ChatConfig | null {
  if (!env.T3CHAT_LINK_SECRET?.trim()) return null;
  try {
    return {
      base_url: baseUrl(env.T3CHAT_URL, "T3CHAT_URL") || "https://t3.chat",
      link_secret: setting(env.T3CHAT_LINK_SECRET, 512, "T3CHAT_LINK_SECRET"),
    };
  } catch (error) {
    console.error(`T3 Chat settings: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function clerkIssuer(env: Env) {
  const issuer = env.CLERK_ISSUER?.trim();
  return issuer && /^https?:\/\/\S+$/.test(issuer) ? issuer : undefined;
}

// An optional URL setting, "" when unset.
function baseUrl(value: string | undefined, field: string) {
  const url = value?.trim() ? setting(value, 2048, field).replace(/\/+$/, "") : "";
  if (url && !/^https?:\/\//.test(url)) throw new Error(`invalid ${field}`);
  return url;
}

// The `push_delivery` row is the alert's only record. Each run leases the
// attempt by re-arming the row PUSH_LEASE_MICROS out, so a crashed run retries;
// the last attempt deletes the row first. At-least-once: a repeat reuses
// `alert_id`, which Android dedupes and APNs collapses (though it may re-alert).
export const deliver_push = spacetime.procedure(
  { onSchedule: push_delivery },
  { delivery: push_delivery.rowType },
  t.unit(),
  (ctx, { delivery }) => {
    const { apns, fcm } = pushConfig(ctx.env);
    const id = delivery.scheduled_id;
    const target = ctx.withTx((tx) => {
      // Gone or moved on: another run took this attempt, or already took
      // this row into its own alert.
      const row = tx.db.push_delivery.scheduled_id.find(id);
      if (row?.attempt !== delivery.attempt) return null;
      const resolve = () => {
        tx.db.push_delivery.scheduled_id.delete(id);
        return null;
      };
      const device = tx.db.push_device.key.find(row.device_key);
      if (device?.push_token !== row.push_token) return resolve();
      if (!(device.platform === "ios" ? apns : fcm)) return resolve();
      // An iPhone that armed a Live Activity since this was queued gets the
      // alert in its card instead.
      if (alertsRideCard(tx, device)) return resolve();
      // A first attempt takes the first attempts queued for the phone since.
      const others =
        row.attempt === 1
          ? Array.from(tx.db.push_delivery.device_key.filter(row.device_key)).filter(
              (other) =>
                other.scheduled_id !== id &&
                other.attempt === 1 &&
                other.kind === row.kind &&
                other.push_token === row.push_token,
            )
          : [];
      for (const other of others) tx.db.push_delivery.scheduled_id.delete(other.scheduled_id);
      const grouped = { ...row, activity_keys: groupKeys([row, ...others]) };
      const current = deliveryAlert(tx, device, grouped);
      if (!current) return resolve();
      const alert = { ...current, alert_id: row.alert_id || current.alert_id };
      let lease: bigint | null = null;
      if (row.attempt >= MAX_PUSH_ATTEMPTS) resolve();
      else {
        // Re-inserted rather than updated: Spacetime's scheduler (through
        // 2.16.1) drops an update a scheduled procedure makes to its own row.
        tx.db.push_delivery.scheduled_id.delete(id);
        lease = tx.db.push_delivery.insert({
          ...grouped,
          scheduled_id: 0n,
          alert_id: alert.alert_id,
          scheduled_at: ScheduleAt.interval(PUSH_LEASE_MICROS),
          attempt: row.attempt + 1,
        }).scheduled_id;
      }
      return { device, alert, attempt: row.attempt, lease };
    });
    if (!target) return {};
    const { device, alert, attempt, lease: leaseId } = target;
    const nowMs = millis(ctx.timestamp);
    let result: PushResult;
    try {
      result =
        device.platform === "ios"
          ? sendApns(ctx.http, apns!, device, alertApns(device, alert), nowMs)
          : sendFcm(ctx.http, fcm!, device, alertFcmData(device, alert, nowMs), nowMs);
    } catch (error) {
      const reason = String(error).replaceAll(device.push_token, "<token>");
      result = { status: 0, reason, dead: false };
    }
    logPush(device, device.push_token, attempt, result, "alert");
    ctx.withTx((tx) => {
      const current = tx.db.push_device.key.find(device.key);
      if (result.dead && current?.push_token === device.push_token) clearPushToken(tx, current);
      // Still this run's lease, unless it was the last attempt or this send
      // outlived the lease and the next attempt took over.
      const lease = leaseId === null ? undefined : tx.db.push_delivery.scheduled_id.find(leaseId);
      if (lease?.attempt !== attempt + 1) return;
      tx.db.push_delivery.scheduled_id.delete(lease.scheduled_id);
      if (retryable(result, attempt)) {
        tx.db.push_delivery.insert({
          ...lease,
          scheduled_id: 0n,
          scheduled_at: ScheduleAt.interval(PUSH_RETRY_DELAY_MICROS),
        });
      }
    });
    return {};
  },
);

// Brings one phone's card up to date. The card is computed here, at send
// time, and compared with what the phone last got, so queued changes collapse
// into one push and a throttled update is sent late instead of dropped.
export const deliver_card = spacetime.procedure(
  { onSchedule: push_card_job },
  { job: push_card_job.rowType },
  t.unit(),
  (ctx, { job }) => {
    const nowMs = millis(ctx.timestamp);
    const { apns, fcm } = pushConfig(ctx.env);
    const work = ctx.withTx((tx) => {
      const device = tx.db.push_device.key.find(job.device_key);
      if (!device) return null;
      const ios = device.platform === "ios";
      if (!(ios ? apns : fcm)) return null;
      const card = tx.db.push_card.device_key.find(device.key);
      // An iPhone's card goes to its Live Activity, an Android's to its push
      // token, which a dead-token report clears.
      if (ios ? !card?.activity_token : !device.push_token) return null;
      const now = tx.timestamp.microsSinceUnixEpoch;
      const leased = card?.busy_until.microsSinceUnixEpoch ?? 0n;
      if (leased > now) {
        scheduleCard(tx, device.key, leased, job.attempt);
        return null;
      }
      const next = makeAggregate(activityStates(tx, device.owner), nowMs);
      const plan = planCard({
        ios,
        enabled: device.live_activities_enabled,
        next,
        sent: card?.sent ?? "",
        sentAtMs: card ? millis(card.sent_at) : 0,
        armedAtMs: card ? millis(card.armed_at) : 0,
        nowMs,
      });
      if (plan && "waitUntilMs" in plan) {
        scheduleCard(tx, device.key, BigInt(plan.waitUntilMs) * 1000n);
        return null;
      }
      if (!plan) return null;
      const busy_until = new Timestamp(now + PUSH_LEASE_MICROS);
      if (card) tx.db.push_card.device_key.update({ ...card, busy_until });
      else {
        // Android's first send: the card row holds what was sent from now on.
        tx.db.push_card.insert({
          device_key: device.key,
          activity_token: "",
          armed_at: tx.timestamp,
          sent: "",
          sent_at: Timestamp.UNIX_EPOCH,
          busy_until,
        });
      }
      const token = ios && card ? card.activity_token : device.push_token;
      const lease = busy_until.microsSinceUnixEpoch;
      return { device, ios, token, next, plan, lease };
    });
    if (!work) return {};
    const { device, ios, token, next, plan, lease } = work;
    // Alerts need notification permission, which a push token shows.
    const alert =
      plan.send === "update" && device.push_token ? cardAlert(plan.alerting) : undefined;
    let result: PushResult;
    try {
      result = ios
        ? sendApns(
            ctx.http,
            apns!,
            device,
            {
              token,
              type: "liveactivity",
              priority: plan.send === "end" || alert ? "10" : "5",
              payload: liveActivityPayload(plan.send === "end" ? null : next, nowMs, alert),
            },
            nowMs,
          )
        : sendFcm(
            ctx.http,
            fcm!,
            device,
            fitFcmData({
              t3_kind: "agent_activity",
              ...androidRecipient(device),
              updated_at: String(nowMs),
              ...androidCardData(next),
            }),
            nowMs,
            { collapse_key: "t3-agent-activity" },
          );
    } catch (error) {
      result = { status: 0, reason: String(error).replaceAll(token, "<token>"), dead: false };
    }
    logPush(device, token, job.attempt, result, plan.send === "end" ? "card_end" : "card");
    ctx.withTx((tx) => {
      const card = tx.db.push_card.device_key.find(device.key);
      // A registration meanwhile replaced the card, and a send after an
      // expired lease owns it now; either way it isn't this send's to settle.
      if (card?.busy_until.microsSinceUnixEpoch !== lease) return;
      const now = tx.timestamp.microsSinceUnixEpoch;
      const released = { ...card, busy_until: Timestamp.UNIX_EPOCH };
      if (result.status >= 200 && result.status < 300) {
        // An ended Live Activity's token is spent.
        if (plan.send === "end") tx.db.push_card.device_key.delete(device.key);
        else {
          tx.db.push_card.device_key.update({
            ...released,
            sent: JSON.stringify(next),
            sent_at: ctx.timestamp,
          });
        }
      } else if (result.dead) {
        // A dead Live Activity token ends the card; a dead Android token, its push token too.
        tx.db.push_card.device_key.delete(device.key);
        const current = tx.db.push_device.key.find(device.key);
        if (!ios && current?.push_token === device.push_token) clearPushToken(tx, current);
      } else {
        tx.db.push_card.device_key.update(released);
        if (retryable(result, job.attempt)) {
          scheduleCard(tx, device.key, now + PUSH_RETRY_DELAY_MICROS, job.attempt + 1);
          return;
        }
      }
      // A change that arrived mid-send is waiting out the lease; run it now.
      if (tx.db.push_card_job.device_key.find(device.key)) scheduleCard(tx, device.key, now);
    });
    return {};
  },
);

// The caller's card content right now, as JSON of `{ aggregate }`, so the app
// can decide whether to start a Live Activity and seed it.
export const get_agent_activity = spacetime.procedure(t.string(), (ctx) => {
  const aggregate = ctx.withTx((tx) =>
    makeAggregate(activityStates(tx, ctx.sender), millis(ctx.timestamp)),
  );
  return JSON.stringify({ aggregate });
});

const CLERK_API_URL = "https://api.clerk.com";

// Clears the plan when the account has no link.
function recordPlan(ctx: Ctx, subject: string, plan: Plan | null) {
  ctx.db.t3chat_plan.subject.delete(subject);
  if (plan) ctx.db.t3chat_plan.insert({ subject, plan, checked_at: ctx.timestamp });
}

function signedInSubject(ctx: Ctx) {
  const subject = requireAccount(ctx, "Sign in to T3 Connect again.", false);
  if (!subject) throw new SenderError("T3 Connect accounts are not configured.");
  return subject;
}

// The environment calls this before `request_tunnel`. Only T3 Chat knows
// whether an account at its default cap has a paid plan, and a reducer can't
// ask it, so this asks for each such account and records the answer. When T3
// Chat doesn't answer, the plan last recorded stands.
export const refresh_tunnel_plan = spacetime.procedure(t.unit(), (ctx) => {
  const config = t3ChatConfig(ctx.env);
  const tunnels = cloudflareConfig(ctx.env);
  if (!config || !tunnels) return {};
  const subjects = ctx.withTx((tx) => {
    const env = tx.db.environment.identity.find(tx.sender);
    if (!env || holdsTunnelSlot(tx.db.tunnel.environment.find(env.identity))) return [];
    const atCap: string[] = [];
    for (const owner of ownersOf(tx, env.identity, true)) {
      const account = tx.db.account.identity.find(owner);
      if (!account || tx.db.tunnel_limit.subject.find(account.subject)) continue;
      if (heldTunnels(tx, owner, env.identity) >= tunnels.max_tunnels_per_account) {
        atCap.push(account.subject);
      }
    }
    return atCap;
  });
  for (const subject of subjects) {
    let plan: Plan | null;
    try {
      plan = getLink(ctx.http, config, subject)?.plan ?? null;
    } catch (error) {
      console.warn(`T3 Chat plan check failed: ${String(error)}`);
      continue;
    }
    ctx.withTx((tx) => recordPlan(tx, subject, plan));
  }
  return {};
});

// The caller's T3 Chat link and tunnel cap, as JSON of `{ available, link,
// maxTunnels, override }`: `maxTunnels` is null while tunnels are off, and
// `override` says a manual cap replaces the plan's.
export const t3chat_account = spacetime.procedure(t.string(), (ctx) => {
  const config = t3ChatConfig(ctx.env);
  const subject = ctx.withTx(signedInSubject);
  let link: T3ChatLink | null = null;
  if (config) {
    try {
      link = getLink(ctx.http, config, subject);
    } catch (error) {
      console.warn(`T3 Chat link lookup failed: ${String(error)}`);
      throw new SenderError("Could not reach T3 Chat. Try again.");
    }
    ctx.withTx((tx) => recordPlan(tx, subject, link?.plan ?? null));
  }
  return ctx.withTx((tx) => {
    const tunnels = cloudflareConfig(tx.env);
    return JSON.stringify({
      available: config !== null,
      link,
      maxTunnels: tunnels ? accountTunnelCap(tx, subject, tunnels.max_tunnels_per_account) : null,
      override: Boolean(tx.db.tunnel_limit.subject.find(subject)),
    });
  });
});

// A link the caller opens on T3 Chat to link their T3 Chat account. It names
// the account's primary email, signed with T3CHAT_LINK_SECRET.
export const start_t3chat_link = spacetime.procedure(t.string(), (ctx) => {
  const config = t3ChatConfig(ctx.env);
  const secretKey = ctx.env.CLERK_SECRET_KEY?.trim();
  if (!config || !secretKey) throw new SenderError("T3 Chat linking is not configured.");
  const subject = ctx.withTx(signedInSubject);
  let email: string;
  try {
    email = clerkPrimaryEmail(ctx.http, CLERK_API_URL, secretKey, subject);
  } catch (error) {
    console.warn(`Clerk email lookup failed: ${String(error)}`);
    throw new SenderError("Could not read your account's email. Try again.");
  }
  const nowSeconds = Number(ctx.timestamp.microsSinceUnixEpoch / 1_000_000n);
  return linkUrl(config, subject, email, nowSeconds);
});

// Removes a deleted account's T3 Chat link (`deleteAccount`), retrying every
// five minutes until T3 Chat answers.
export const run_t3chat_unlink = spacetime.procedure(
  { onSchedule: t3chat_unlink_job },
  { job: t3chat_unlink_job.rowType },
  t.unit(),
  (ctx, { job }) => {
    const config = t3ChatConfig(ctx.env);
    let failed = false;
    if (config) {
      try {
        if (getLink(ctx.http, config, job.subject)) unlink(ctx.http, config, job.subject);
      } catch (error) {
        console.error(`T3 Chat unlink of a deleted account failed: ${String(error)}`);
        failed = true;
      }
    }
    ctx.withTx((tx) => {
      tx.db.t3chat_unlink_job.scheduled_id.delete(job.scheduled_id);
      if (!failed) return;
      tx.db.t3chat_unlink_job.insert({
        scheduled_id: 0n,
        scheduled_at: ScheduleAt.time(
          tx.timestamp.microsSinceUnixEpoch + T3CHAT_UNLINK_RETRY_MICROS,
        ),
        subject: job.subject,
      });
    });
    return {};
  },
);

// Emails a deleted account's address that its data is gone, retrying every
// five minutes for a day. The address goes with the row either way.
export const send_deletion_notice = spacetime.procedure(
  { onSchedule: deletion_notice },
  { notice: deletion_notice.rowType },
  t.unit(),
  (ctx, { notice }) => {
    const config = noticeConfig(ctx.env);
    let failed = false;
    if (config) {
      try {
        sendDeletionNotice(ctx.http, config, notice.email);
      } catch (error) {
        console.error(`Deletion notice failed: ${String(error)}`);
        failed = true;
      }
    }
    ctx.withTx((tx) => {
      tx.db.deletion_notice.scheduled_id.delete(notice.scheduled_id);
      const now = tx.timestamp.microsSinceUnixEpoch;
      if (!failed) return;
      if (now - notice.deleted_at.microsSinceUnixEpoch >= NOTICE_GIVE_UP_MICROS) {
        console.warn("Gave up on a deletion notice");
        return;
      }
      tx.db.deletion_notice.insert({
        ...notice,
        scheduled_id: 0n,
        scheduled_at: ScheduleAt.time(now + NOTICE_RETRY_MICROS),
      });
    });
    return {};
  },
);

export const unlink_t3chat = spacetime.procedure(t.unit(), (ctx) => {
  const config = t3ChatConfig(ctx.env);
  if (!config) throw new SenderError("T3 Chat linking is not configured.");
  const subject = ctx.withTx(signedInSubject);
  try {
    unlink(ctx.http, config, subject);
  } catch (error) {
    console.warn(`T3 Chat unlink failed: ${String(error)}`);
    throw new SenderError("Could not reach T3 Chat. Try again.");
  }
  ctx.withTx((tx) => recordPlan(tx, subject, null));
  return {};
});

function cloudflareId(value: string, field: string) {
  const id = setting(value, 64, field);
  if (!/^[\w-]+$/.test(id)) throw new Error(`invalid ${field}`);
  return id;
}

// Longer than a job's worst case: about eight 10 s requests.
const TUNNEL_LEASE_MICROS = 5n * 60n * 1_000_000n;
const MAX_TUNNEL_ATTEMPTS = 4;

const cloudflarePausedUntil = (ctx: Ctx) =>
  ctx.db.cloudflare_pause.id.find(0)?.until.microsSinceUnixEpoch ?? 0n;
// Up to 30 s apart, so the jobs a pause held back don't all trip the limit again at once.
const pauseSpread = (environment: Identity) =>
  BigInt(parseInt(environment.toHexString().slice(-4), 16) % 30) * 1_000_000n;
// After each job, the environment's next one (a retry, or a request that
// arrived meanwhile or since) waits this long. It rate-limits Cloudflare calls
// per environment, so one flipping its tunnel on and off can't spend the API
// token's rate limit. A tunnel's first request runs at once.
const TUNNEL_SETTLE_MICROS = 15n * 1_000_000n;

// Makes Cloudflare match what the environment last asked for. A failure is
// recorded on the row and retried a few times; a request that arrived while
// the job worked gets a fresh run once the job settles.
export const run_tunnel_job = spacetime.procedure(
  { onSchedule: tunnel_job },
  { job: tunnel_job.rowType },
  t.unit(),
  (ctx, { job }) => {
    const settings = cloudflareConfig(ctx.env);
    const claimed = ctx.withTx((tx) => {
      const row = tx.db.tunnel.environment.find(job.environment);
      if (!row) return null;
      const now = tx.timestamp.microsSinceUnixEpoch;
      const leased = row.busy_until.microsSinceUnixEpoch;
      if (leased > now) {
        scheduleTunnelJob(tx, row.environment, leased, job.attempt);
        return null;
      }
      if (!settings) {
        tx.db.tunnel.environment.update({ ...row, error: "tunnels are not configured" });
        return null;
      }
      const pausedUntil = cloudflarePausedUntil(tx);
      if (pausedUntil > now) {
        // Waiting out the pause spends no attempt.
        const at = pausedUntil + pauseSpread(row.environment);
        tx.db.tunnel.environment.update({ ...row, busy_until: new Timestamp(at) });
        scheduleTunnelJob(tx, row.environment, at, job.attempt);
        return null;
      }
      tx.db.tunnel.environment.update({
        ...row,
        busy_until: new Timestamp(now + TUNNEL_LEASE_MICROS),
      });
      return { row, config: settings };
    });
    if (!claimed) return {};
    const { row, config } = claimed;
    const facts = { tunnel_id: row.tunnel_id, dns_record_id: row.dns_record_id };
    // A teardown's replacement tunnel secret, should a live connector hold the
    // tunnel up. The module has no random source; the host never has the API token.
    const secret = sha256(
      utf8ToBytes(`${config.api_token}:${row.tunnel_name}:${ctx.timestamp.microsSinceUnixEpoch}`),
    );
    let token = "";
    let error = "";
    let rateLimitedMs: number | null = null;
    try {
      if (row.want === "up") token = provisionTunnel(ctx.http, config, row, facts);
      else if (row.want === "released") releaseTunnel(ctx.http, config, row, facts, secret);
      else deprovisionTunnel(ctx.http, config, row, facts, secret);
    } catch (caught) {
      error = (caught instanceof Error ? caught.message : String(caught)).slice(0, 500);
      if (caught instanceof RateLimited) rateLimitedMs = caught.retryAfterMs;
    }
    ctx.withTx((tx) => {
      const now = tx.timestamp.microsSinceUnixEpoch;
      if (rateLimitedMs !== null) {
        const until = now + BigInt(rateLimitedMs) * 1000n;
        if (until > cloudflarePausedUntil(tx)) {
          tx.db.cloudflare_pause.id.delete(0);
          tx.db.cloudflare_pause.insert({ id: 0, until: new Timestamp(until) });
          console.warn(`cloudflare: rate limited; pausing tunnel jobs for ${rateLimitedMs} ms`);
        }
      }
      const current = tx.db.tunnel.environment.find(row.environment);
      if (!current) return;
      const pausedUntil = cloudflarePausedUntil(tx);
      const settledAt =
        pausedUntil > now ? pausedUntil + pauseSpread(row.environment) : now + TUNNEL_SETTLE_MICROS;
      const settled = { ...current, ...facts, busy_until: new Timestamp(settledAt) };
      if (current.generation !== row.generation) {
        tx.db.tunnel.environment.update(settled);
        scheduleTunnelJob(tx, row.environment, settledAt);
      } else if (rateLimitedMs !== null) {
        // Rate limited is not failed: retry once the pause ends, on the same attempt.
        tx.db.tunnel.environment.update({
          ...settled,
          error: "Cloudflare is rate limiting tunnel changes; retrying automatically.",
        });
        scheduleTunnelJob(tx, row.environment, settledAt, job.attempt);
      } else if (error) {
        tx.db.tunnel.environment.update({ ...settled, error });
        if (job.attempt < MAX_TUNNEL_ATTEMPTS) {
          scheduleTunnelJob(tx, row.environment, settledAt, job.attempt + 1);
        }
      } else {
        tx.db.tunnel.environment.update({
          ...settled,
          error: "",
          ready: row.want === "up",
          connector_token: token,
        });
      }
    });
    return {};
  },
);

const SWEEP_INTERVAL_MICROS = 5n * 60n * 1_000_000n;
const FORGET_INTERVAL_MICROS = 24n * 60n * 60n * 1_000_000n;
// How long links from the Worker relay wait for their machine after the export.
const LEGACY_RETENTION_MICROS = 180n * 24n * 60n * 60n * 1_000_000n;
// Long enough to ride out a Spacetime restart or a short network outage,
// during which cloudflared keeps serving.
const OFFLINE_TUNNEL_GRACE_MICROS = 10n * 60n * 1_000_000n;
const UNLINKED_ENVIRONMENT_RETENTION_MICROS = 30n * 24n * 60n * 60n * 1_000_000n;
// Finished runs leave the card sooner; this only bounds the table.
const TERMINAL_ACTIVITY_RETENTION_MICROS = 30n * 60n * 1_000_000n;

// Tunnel work that is neither queued nor running but still unfinished: a
// failure past its quick retries, or a job interrupted mid-run.
const tunnelUnsettled = (row: TunnelRow) =>
  row.error !== "" ||
  (row.want === "up" && !row.ready) ||
  (row.want === "released" && row.tunnel_id !== "") ||
  ((row.want === "off" || row.want === "gone") &&
    (row.tunnel_id !== "" || row.dns_record_id !== ""));

// Releases the tunnels of environments that vanished without `release_tunnel`
// (a crash, a sleeping laptop); one that reconnects and asks again gets its
// tunnel back under the same hostname.
export const sweep = spacetime.reducer(
  { onSchedule: sweep_job },
  { job: sweep_job.rowType },
  (ctx) => {
    const now = ctx.timestamp.microsSinceUnixEpoch;
    // Scans every tunnel, about 10 ms per thousand on a release server, and
    // transactions wait meanwhile. Index the unsettled states if tunnels reach
    // the hundreds of thousands.
    for (const row of Array.from(ctx.db.tunnel.iter())) {
      if (row.busy_until.microsSinceUnixEpoch > now) continue;
      if (ctx.db.tunnel_job.environment.find(row.environment)) continue;
      const env = ctx.db.environment.identity.find(row.environment);
      const gone =
        env &&
        !env.online &&
        env.last_seen_at.microsSinceUnixEpoch < now - OFFLINE_TUNNEL_GRACE_MICROS;
      if (row.want === "up" && gone) {
        wantTunnel(ctx, row, { want: "released", ready: false, connector_token: "" });
      } else if (tunnelUnsettled(row)) {
        // One attempt per sweep, so a lasting failure can't spend the API
        // token's rate limit on quick retries every five minutes.
        scheduleTunnelJob(ctx, row.environment, now, MAX_TUNNEL_ATTEMPTS);
      } else if (row.want === "gone") {
        // Kept until now so relinking waits out the settle window too.
        ctx.db.tunnel.environment.delete(row.environment);
      }
    }
    const pruned = new Map<string, Identity>();
    const finishedBefore = new Range(null, {
      tag: "excluded",
      value: new Timestamp(now - TERMINAL_ACTIVITY_RETENTION_MICROS),
    });
    for (const phase of TERMINAL_PHASES) {
      for (const row of Array.from(
        ctx.db.agent_activity.by_phase.filter([phase, finishedBefore]),
      )) {
        ctx.db.agent_activity.key.delete(row.key);
        pruned.set(row.environment.toHexString(), row.environment);
      }
    }
    for (const env of pruned.values()) {
      for (const owner of ownersOf(ctx, env)) queueCards(ctx, owner);
    }
    // Rows age off a card without any new event, and an environment that died
    // mid-run never publishes again: end iPhone cards left with nothing to show.
    // Android phones clear their own card at its expiry.
    for (const card of Array.from(ctx.db.push_card.iter())) {
      if (!card.activity_token || sentCardExpiresAtMs(card.sent) > Number(now / 1000n)) continue;
      const device = ctx.db.push_device.key.find(card.device_key);
      if (device) queueCard(ctx, device);
    }
    ctx.db.connect_request.expires_at.delete(
      new Range(null, { tag: "excluded", value: new Timestamp(now) }),
    );
    ctx.db.held_hook.received_at.delete(
      new Range(null, { tag: "excluded", value: new Timestamp(now - HOOK_RETENTION_MICROS) }),
    );
    ctx.db.ended_session.ended_at.delete(
      new Range(null, {
        tag: "excluded",
        value: new Timestamp(now - ENDED_SESSION_RETENTION_MICROS),
      }),
    );
    ctx.db.telemetry_rate.window_started.delete(
      new Range(null, { tag: "excluded", value: new Timestamp(now - TELEMETRY_WINDOW_MICROS) }),
    );
  },
);

// Daily, since it scans every environment: drops unlinked environments that
// have been offline for a month and hold no tunnel, and links from the Worker
// relay that no machine claimed in time.
export const forget_environments = spacetime.reducer(
  { onSchedule: forget_job },
  { job: forget_job.rowType },
  (ctx) => {
    const now = ctx.timestamp.microsSinceUnixEpoch;
    const imported = ctx.db.legacy_import.id.find(0);
    if (imported && imported.finished_at.microsSinceUnixEpoch < now - LEGACY_RETENTION_MICROS) {
      for (const row of Array.from(ctx.db.legacy_link.iter())) ctx.db.legacy_link.id.delete(row.id);
    }
    for (const env of Array.from(ctx.db.environment.iter())) {
      if (
        env.online ||
        env.last_seen_at.microsSinceUnixEpoch >= now - UNLINKED_ENVIRONMENT_RETENTION_MICROS ||
        !ctx.db.environment_link.environment.filter(env.identity).next().done ||
        ctx.db.tunnel.environment.find(env.identity)
      ) {
        continue;
      }
      ctx.db.environment.identity.delete(env.identity);
      ctx.db.environment_status.environment.delete(env.identity);
      ctx.db.pending_link.environment.delete(env.identity);
      ctx.db.hook_endpoint.environment.delete(env.identity);
    }
  },
);

const ENDED_SESSION_EVENTS = new Set(["session.ended", "session.removed", "session.revoked"]);

// Records sessions Clerk ended, so signing out takes effect at once, and
// deletes a user's data when Clerk deletes the user. Configure the Clerk
// webhook to send those four events to `/v1/database/<database>/route/clerk`.
export const clerk_webhook = spacetime.httpHandler((ctx, req) => {
  const secret = ctx.env.CLERK_WEBHOOK_SECRET;
  if (!secret) return new SyncResponse("not configured", { status: 503 });
  const body = req.text();
  const signed = verifySvix(
    secret,
    {
      id: req.headers.get("svix-id"),
      timestamp: req.headers.get("svix-timestamp"),
      signature: req.headers.get("svix-signature"),
    },
    body,
    Math.floor(millis(ctx.timestamp) / 1000),
  );
  if (!signed) return new SyncResponse("unauthorized", { status: 401 });
  let event: { type?: unknown; data?: { id?: unknown } } = {};
  try {
    event = JSON.parse(body);
  } catch {}
  const id = event.data?.id;
  if (typeof id !== "string" || !id || id.length > 191) {
    return new SyncResponse("", { status: 204 });
  }
  if (typeof event.type === "string" && ENDED_SESSION_EVENTS.has(event.type)) {
    ctx.withTx((tx) => {
      if (!tx.db.ended_session.sid.find(id)) {
        tx.db.ended_session.insert({ sid: id, ended_at: tx.timestamp });
      }
    });
  } else if (event.type === "user.deleted") {
    const issuer = clerkIssuer(ctx.env);
    const unlinkT3Chat = !!t3ChatConfig(ctx.env);
    // Kept only when it can be sent, and only for the first delivery of the event.
    const email = noticeConfig(ctx.env) ? deletedUserEmail(event.data) : null;
    ctx.withTx((tx) => {
      const first = !tx.db.deleted_account.subject.find(id);
      deleteAccount(tx, id, issuer, unlinkT3Chat);
      if (first && email) {
        tx.db.deletion_notice.insert({
          scheduled_id: 0n,
          scheduled_at: ScheduleAt.time(tx.timestamp.microsSinceUnixEpoch),
          email,
          deleted_at: tx.timestamp,
        });
      }
    });
  }
  return new SyncResponse("", { status: 204 });
});

// The environment picks its endpoint key (a CSPRNG value, like link codes) and
// whether requests wait for it while it is offline.
export const set_hook_endpoint = spacetime.reducer(
  { key: t.string(), hold: t.bool() },
  (ctx, args) => {
    if (!ENDPOINT_KEY.test(args.key)) throw new SenderError("invalid key");
    if (!ctx.db.environment.identity.find(ctx.sender)) throw new SenderError("unknown environment");
    const existing = ctx.db.hook_endpoint.environment.find(ctx.sender);
    const owner = ctx.db.hook_endpoint.key.find(args.key);
    if (owner && !owner.environment.equals(ctx.sender)) throw new SenderError("invalid key");
    if (existing) {
      ctx.db.hook_endpoint.environment.update({ ...existing, key: args.key, hold: args.hold });
    } else {
      ctx.db.hook_endpoint.insert({
        environment: ctx.sender,
        key: args.key,
        hold: args.hold,
        window_started: ctx.timestamp,
        window_count: 0,
      });
    }
    // Turning holding off also drops what it kept.
    if (!args.hold) ctx.db.held_hook.environment.delete(ctx.sender);
  },
);

// The environment handled a held request, whatever its outcome.
export const ack_held_hook = spacetime.reducer({ id: t.u64() }, (ctx, { id }) => {
  const row = ctx.db.held_hook.id.find(id);
  if (row && row.environment.equals(ctx.sender)) ctx.db.held_hook.id.delete(id);
});

const hookResponse = (status: number, body: Record<string, unknown>, allow?: string) =>
  new SyncResponse(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...(allow ? { allow } : {}) },
  });

// Takes a webhook request for a linked environment and holds it until the
// environment reads it. Only the environment knows its hooks' tokens, so it
// answers for them; this answers 202 for anything it holds.
export const hook_webhook = spacetime.httpHandler((ctx, req) => {
  if (!HOOK_METHODS.has(req.method)) {
    return hookResponse(405, { error: "method_not_allowed" }, "GET, POST, PUT, PATCH");
  }
  const target = parseHookTarget(req.uri);
  if (!target) return hookResponse(404, { error: "hook_not_found" });
  const body = req.bytes();
  if (body.length > HOOK_MAX_BODY_BYTES) return hookResponse(413, { error: "body_too_large" });
  const headerEntries: Array<[string, string]> = [];
  req.headers.forEach((value, name) => headerEntries.push([name, value]));
  const headers = JSON.stringify(heldHeaders(headerEntries));
  const outcome = ctx.withTx((tx) => {
    const endpoint = tx.db.hook_endpoint.key.find(target.endpointKey);
    if (!endpoint || tx.db.environment_link.environment.filter(endpoint.environment).next().done) {
      return "not_found";
    }
    const slot = takeRateSlot(
      { started: endpoint.window_started.microsSinceUnixEpoch, count: endpoint.window_count },
      tx.timestamp.microsSinceUnixEpoch,
    );
    if (!slot) return "rate_limited";
    tx.db.hook_endpoint.environment.update({
      ...endpoint,
      window_started: new Timestamp(slot.started),
      window_count: slot.count,
    });
    const online = tx.db.environment.identity.find(endpoint.environment)?.online ?? false;
    if (!online && !endpoint.hold) return "offline";
    const held = tx.db.held_hook.environment.filter(endpoint.environment);
    if (!heldRoomFor(held, target.hookId, body.length)) return "full";
    tx.db.held_hook.insert({
      id: 0n,
      environment: endpoint.environment,
      hook_id: target.hookId,
      token: target.token,
      method: req.method,
      query: target.query,
      headers,
      body,
      received_at: tx.timestamp,
    });
    return "held";
  });
  switch (outcome) {
    case "held":
      return hookResponse(202, { queued: true });
    case "not_found":
      return hookResponse(404, { error: "hook_not_found" });
    case "rate_limited":
      return hookResponse(429, { error: "rate_limited" });
    case "offline":
      return hookResponse(503, { error: "environment_offline" });
    case "full":
      return hookResponse(429, { error: "too_many_held_requests" });
  }
});

const TELEMETRY_WINDOW_MICROS = 60n * 1_000_000n;

function telemetryConfig(env: Env): TelemetryConfig | null {
  const axiomToken = env.MOBILE_TELEMETRY_AXIOM_TOKEN?.trim();
  if (!axiomToken) return null;
  const logs = env.MOBILE_LOGS_DATASET?.trim();
  const metrics = env.MOBILE_METRICS_DATASET?.trim();
  const traces = env.MOBILE_TRACES_DATASET?.trim();
  if (!logs || !metrics || !traces) {
    console.error(
      "Mobile telemetry needs MOBILE_LOGS_DATASET, MOBILE_METRICS_DATASET and MOBILE_TRACES_DATASET",
    );
    return null;
  }
  let r2: TelemetryConfig["r2"] = null;
  if (env.MOBILE_SOURCEMAPS_R2_READ?.trim()) {
    try {
      const parsed = JSON.parse(env.MOBILE_SOURCEMAPS_R2_READ) as Record<string, unknown>;
      const fields = ["endpoint", "bucketName", "accessKeyId", "secretAccessKey"] as const;
      if (fields.every((field) => typeof parsed[field] === "string" && parsed[field])) {
        r2 = parsed as unknown as NonNullable<TelemetryConfig["r2"]>;
      } else {
        console.error("MOBILE_SOURCEMAPS_R2_READ lacks a field; stacks stay minified");
      }
    } catch {
      console.error("MOBILE_SOURCEMAPS_R2_READ is not JSON; stacks stay minified");
    }
  }
  return {
    axiomToken,
    datasets: { logs, metrics, traces },
    r2,
  };
}

// A fixed one-minute window per key; false once `limit` requests used it.
function takeTelemetrySlot(ctx: Ctx, key: string, limit: number) {
  const now = ctx.timestamp.microsSinceUnixEpoch;
  const row = ctx.db.telemetry_rate.key.find(key);
  if (!row || now - row.window_started.microsSinceUnixEpoch >= TELEMETRY_WINDOW_MICROS) {
    if (row) ctx.db.telemetry_rate.key.delete(key);
    ctx.db.telemetry_rate.insert({ key, window_started: ctx.timestamp, count: 1 });
    return true;
  }
  if (row.count >= limit) return false;
  ctx.db.telemetry_rate.key.update({ ...row, count: row.count + 1 });
  return true;
}

const observeHandler = (signal: ObserveSignal) =>
  spacetime.httpHandler((ctx, req) => {
    const config = telemetryConfig(ctx.env);
    if (!config) return new SyncResponse("not configured", { status: 404 });
    const result = ingest({
      signal,
      body: req.bytes(),
      http: ctx.http,
      config,
      nowMs: millis(ctx.timestamp),
      admit: (install) =>
        ctx.withTx(
          (tx) =>
            takeTelemetrySlot(tx, `install:${install}`, DEVICE_LIMIT_PER_MINUTE) &&
            takeTelemetrySlot(tx, "all", GLOBAL_LIMIT_PER_MINUTE),
        ),
      mayLoadMap: () => ctx.withTx((tx) => takeTelemetrySlot(tx, "map-load", MAP_LOADS_PER_MINUTE)),
    });
    return new SyncResponse(result.body, { status: result.status, headers: result.headers });
  });

export const observe_logs = observeHandler("logs");
export const observe_metrics = observeHandler("metrics");
export const observe_traces = observeHandler("traces");

export const routes = spacetime.httpRouter(
  new Router()
    .post("/clerk", clerk_webhook)
    .post(`/observe/${EAS_PROJECT_ID}/v1/logs`, observe_logs)
    .post(`/observe/${EAS_PROJECT_ID}/v1/metrics`, observe_metrics)
    .post(`/observe/${EAS_PROJECT_ID}/v1/traces`, observe_traces)
    .any("/hooks", hook_webhook),
);
