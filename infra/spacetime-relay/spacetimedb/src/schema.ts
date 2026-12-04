// The relay's tables and operator settings, the schema they form, and the
// read helpers both reducers and views use. `index.ts` re-exports the schema
// as the module's default export.
import {
  schema,
  table,
  t,
  type InferSchema,
  type ReducerCtx,
  type ViewCtx,
} from "spacetimedb/server";
import type { Identity } from "spacetimedb";

// Keyed by the environment's Spacetime identity, not its self-chosen T3 id,
// so one environment can never claim another's rows.
export const environment = table(
  { name: "environment" },
  {
    identity: t.identity().primaryKey(),
    environment_id: t.string(),
    label: t.string(),
    online: t.bool(),
    last_seen_at: t.timestamp(),
  },
);

// One row per socket. An update handoff connects the new server before the old
// one disconnects, so a single online flag would flip to offline. Spacetime
// runs `on_disconnect` for every socket that ends, including ones it drops as
// idle and ones still open when it restarts.
export const environment_connection = table(
  { name: "environment_connection" },
  {
    connection_id: t.connectionId().primaryKey(),
    environment: t.identity().index("btree"),
  },
);

export const environment_link = table(
  { name: "environment_link" },
  {
    id: t.u64().primaryKey().autoInc(),
    owner: t.identity().index("btree"),
    environment: t.identity().index("btree"),
    created_at: t.timestamp(),
    // Opaque tag of the T3 session the link code was issued to, so the
    // environment can drop the link when that session is revoked. "" for
    // `t3 connect` links, which only `forget_links` or `unlink_environment`
    // remove.
    session: t.string(),
    // Whether the owner may also connect to the environment through T3
    // Connect. Otherwise the link only shares its agents (Live agents).
    remote: t.bool(),
  },
);

// At most one open offer per environment; a new offer replaces the old one.
export const pending_link = table(
  { name: "pending_link" },
  {
    environment: t.identity().primaryKey(),
    code: t.string().unique(),
    expires_at: t.timestamp(),
    session: t.string(),
    remote: t.bool(),
  },
);

export const agent_activity = table(
  {
    name: "agent_activity",
    // So `sweep` reads only the finished runs it prunes, not every thread.
    indexes: [{ accessor: "by_phase", algorithm: "btree", columns: ["phase", "updated_at"] }],
  },
  {
    key: t.string().primaryKey(), // environment identity hex + '/' + thread_id
    environment: t.identity().index("btree"),
    thread_id: t.string(),
    project_title: t.string(),
    thread_title: t.string(),
    phase: t.string(),
    headline: t.string(),
    detail: t.option(t.string()),
    model_title: t.string(),
    deep_link: t.string(),
    updated_at: t.timestamp(),
  },
);

// A phone's push registration. A signed-in user's phones share one identity,
// so an alert reaches each of them.
export const push_device = table(
  { name: "push_device" },
  {
    key: t.string().primaryKey(), // owner identity hex + '/' + device_id
    owner: t.identity().index("btree"),
    device_id: t.string().index("btree"),
    account_id: t.string(),
    platform: t.string(),
    // Empty for an iPhone that shows Live Activities without notification
    // permission: it gets its card but no alerts.
    push_token: t.string().index("btree"),
    bundle_id: t.string(),
    aps_environment: t.string(),
    label: t.string(),
    updated_at: t.timestamp(),
    // Whether the phone shows the lock-screen card (Live Activity / ongoing
    // notification) for agent work.
    live_activities_enabled: t.bool(),
    app_version: t.string().default(""), // T3 Code's version on the phone
    os_version: t.string().default(""), // the iOS major version; "" on Android
  },
);

// A phone's lock-screen card: the last aggregate sent to it, which the next
// update compares against, and on iOS the Live Activity it updates. Removing
// the row forgets both, so the next update starts fresh.
export const push_card = table(
  { name: "push_card" },
  {
    device_key: t.string().primaryKey(),
    activity_token: t.string().index("btree"), // iOS Live Activity push token; "" on Android
    armed_at: t.timestamp(), // when the app registered the Live Activity
    sent: t.string(), // JSON of the aggregate last sent; "" before the first send
    sent_at: t.timestamp(),
    // A running `deliver_card`'s lease. The platform deletes a job's row
    // before running it, so without this a change arriving mid-send would
    // start a second send that passes the throttle.
    busy_until: t.timestamp(),
  },
);

// At most one pending card update per phone. Each run computes the card when
// it sends, so however many changes queue behind it, the latest one lands.
export const push_card_job = table(
  { name: "push_card_job" },
  {
    scheduled_id: t.u64().primaryKey().autoInc(),
    scheduled_at: t.scheduleAt(),
    device_key: t.string().unique(),
    attempt: t.u8(),
  },
);

// An interval-scheduled row survives a crashed run, so the alert runs again
// (see `deliver_push`). A first attempt waits `ALERT_GROUP_WINDOW_MICROS` and
// absorbs other alerts queued for the same phone meanwhile into one push; the
// text is written at send time from the threads that still need it.
export const push_delivery = table(
  { name: "push_delivery" },
  {
    scheduled_id: t.u64().primaryKey().autoInc(),
    scheduled_at: t.scheduleAt(),
    device_key: t.string().index("btree"),
    push_token: t.string(), // the token when queued; a rotated token skips it
    attempt: t.u8(), // the attempt its next run makes
    kind: t.string(), // "attention" or "finished"
    activity_keys: t.array(t.string()), // `agent_activity` keys; the first one opens
    // Set by the first attempt, so every attempt sends the same id.
    alert_id: t.string().default(""),
  },
);

// What an environment last reported about itself (`report_status`): its
// descriptor, as JSON the clients decode, and whether its tunnel connector is
// connected to Cloudflare.
export const environment_status = table(
  { name: "environment_status" },
  {
    environment: t.identity().primaryKey(),
    descriptor: t.string(),
    tunnel_connected: t.bool(),
    updated_at: t.timestamp(),
  },
);

// A device asking a machine for a one-time connect credential. The machine
// sees it in `incoming_connect_requests`, mints a credential bound to the
// device's key (`thumbprint`) and answers; the device reads the answer in
// `my_connect_answers` and drops the row. `sweep` drops what nobody took.
export const connect_request = table(
  { name: "connect_request" },
  {
    id: t.u64().primaryKey().autoInc(),
    machine: t.identity().index("btree"),
    requester: t.identity().index("btree"),
    subject: t.string(), // the requester's Clerk subject
    nonce: t.string(), // picked by the device to find its own answer
    thumbprint: t.string(),
    expires_at: t.timestamp().index("btree"),
    credential: t.string(), // "" until answered
  },
);

// Clerk sessions that ended (signed out, removed, or revoked), from Clerk's
// session webhook: their tokens can't ask for a connect credential even before
// they expire. Kept a while past the last token such a session could have.
export const ended_session = table(
  { name: "ended_session" },
  {
    sid: t.string().primaryKey(),
    ended_at: t.timestamp().index("btree"),
  },
);

// A Clerk account that linked an environment, signed in through `accept_link`.
// Only accounts get tunnels.
export const account = table(
  { name: "account" },
  {
    identity: t.identity().primaryKey(),
    issuer: t.string(),
    subject: t.string(),
  },
);

// Mobile telemetry request windows (`observe_*`): one per install, `all`
// across installs, and `map-load` for source map fetches. `sweep` drops stale ones.
export const telemetry_rate = table(
  { name: "telemetry_rate" },
  {
    key: t.string().primaryKey(),
    window_started: t.timestamp().index("btree"),
    count: t.u32(),
  },
);

// Clerk users Clerk deleted (its `user.deleted` webhook), by subject: the record
// of whose data was deleted and when, and what refuses their tokens from then
// on. Clerk never reuses a user id.
export const deleted_account = table(
  { name: "deleted_account" },
  {
    subject: t.string().primaryKey(),
    deleted_at: t.timestamp(),
  },
);

// A deleted account's T3 Chat link to remove; a reducer can't call T3 Chat,
// so `run_t3chat_unlink` does, retrying until it gets through.
export const t3chat_unlink_job = table(
  { name: "t3chat_unlink_job" },
  {
    scheduled_id: t.u64().primaryKey().autoInc(),
    scheduled_at: t.scheduleAt(),
    subject: t.string().unique(),
  },
);

// The deletion notice owed to a deleted account's address; `send_deletion_notice`
// sends it, retrying for a day. The row is the address's only copy.
export const deletion_notice = table(
  { name: "deletion_notice" },
  {
    scheduled_id: t.u64().primaryKey().autoInc(),
    scheduled_at: t.scheduleAt(),
    email: t.string(),
    deleted_at: t.timestamp(),
  },
);

// Per-account overrides of TUNNELS_PER_ACCOUNT, by Clerk subject. The owner
// edits it with `spacetime sql`.
export const tunnel_limit = table(
  { name: "tunnel_limit" },
  {
    subject: t.string().primaryKey(),
    max_tunnels: t.u32(),
  },
);

// Each account's T3 Chat plan as T3 Chat last reported it, by Clerk subject.
// Refreshed when the account reaches its default tunnel cap and whenever the
// account reads its link, so a lapsed plan stops raising the cap from then on.
export const t3chat_plan = table(
  { name: "t3chat_plan" },
  {
    subject: t.string().primaryKey(),
    plan: t.string(),
    checked_at: t.timestamp(),
  },
);

// Links exported from the Worker relay, waiting for their machine to claim them
// with the Ed25519 key they were made with (`claim_legacy`). See the README's
// "Moving from the Worker relay".
export const legacy_link = table(
  { name: "legacy_link" },
  {
    id: t.u64().primaryKey().autoInc(),
    public_key: t.string().index("btree"), // the machine's raw Ed25519 public key, hex
    owner: t.identity().index("btree"),
    remote: t.bool(),
  },
);

// Keys whose links were claimed, so importing again never brings them back.
export const legacy_claimed = table(
  { name: "legacy_claimed" },
  {
    public_key: t.string().primaryKey(),
  },
);

// One row, id 0, once the export is complete: claims wait for it.
export const legacy_import = table(
  { name: "legacy_import" },
  {
    id: t.u8().primaryKey(),
    finished_at: t.timestamp(),
  },
);

export const tunnel = table(
  { name: "tunnel" },
  {
    environment: t.identity().primaryKey(),
    hostname: t.string(),
    tunnel_name: t.string(),
    origin_port: t.u16(),
    // "up", "released" (a shutdown or sweep), "off" (remote access turned
    // off), or "gone" (deleted; `sweep` drops the row once that settles).
    want: t.string(),
    // Bumped by every request; a job settles only the request it ran for.
    generation: t.u64(),
    tunnel_id: t.string(), // "" while none exists
    dns_record_id: t.string(),
    connector_token: t.string(),
    ready: t.bool(),
    error: t.string(), // why the last job failed; "" after a success
    // No job starts before this: a running job's lease, then the settle
    // window after it. Procedures run concurrently, so this keeps one job per
    // environment talking to Cloudflare at a time.
    busy_until: t.timestamp(),
    origin_host: t.string().default("127.0.0.1"), // a loopback host the server listens on
  },
);

// While set and in the future, tunnel jobs wait instead of calling Cloudflare,
// whose API rate limit is per account. One row, `id` 0.
export const cloudflare_pause = table(
  { name: "cloudflare_pause" },
  {
    id: t.u8().primaryKey(),
    until: t.timestamp(),
  },
);

// At most one pending job per environment; it reads what to do when it runs.
export const tunnel_job = table(
  { name: "tunnel_job" },
  {
    scheduled_id: t.u64().primaryKey().autoInc(),
    scheduled_at: t.scheduleAt(),
    environment: t.identity().unique(),
    attempt: t.u8(),
  },
);

// Where an environment takes webhooks: the key it picked for its URLs, and
// whether requests wait for it while it is offline. Without holding, they are
// refused then. `window_*` is the endpoint's per-minute rate window.
export const hook_endpoint = table(
  { name: "hook_endpoint" },
  {
    environment: t.identity().primaryKey(),
    key: t.string().unique(),
    hold: t.bool(),
    window_started: t.timestamp(),
    window_count: t.u32(),
  },
);

// A webhook request waiting for its environment, which reads it from
// `my_held_hooks` and acknowledges it once handled. `sweep` drops what waited
// a day.
export const held_hook = table(
  { name: "held_hook" },
  {
    id: t.u64().primaryKey().autoInc(),
    environment: t.identity().index("btree"),
    hook_id: t.string(),
    token: t.string(),
    method: t.string(),
    query: t.string(),
    headers: t.string(), // JSON object of lower-cased names
    body: t.byteArray(),
    received_at: t.timestamp().index("btree"),
  },
);

// One repeating row that runs `sweep`.
export const sweep_job = table(
  { name: "sweep_job" },
  {
    scheduled_id: t.u64().primaryKey().autoInc(),
    scheduled_at: t.scheduleAt(),
  },
);

// One repeating row that runs `forget_environments`.
export const forget_job = table(
  { name: "forget_job" },
  {
    scheduled_id: t.u64().primaryKey().autoInc(),
    scheduled_at: t.scheduleAt(),
  },
);

// Operator settings, set when publishing (`spacetime publish` reads them from
// the shell or a gitignored spacetime.local.json). A feature whose settings
// are unset stays off.
const env = {
  // The exact `iss` of the Clerk session tokens whose users become accounts.
  CLERK_ISSUER: t.string().optional(),
  // Comma-separated parties whose Clerk tokens may act as an account: the web
  // and mobile apps' `azp`, and the `t3 connect` OAuth app's `client_id`.
  // Unset, any token from CLERK_ISSUER may.
  CLERK_AUTHORIZED_PARTIES: t.string().optional(),
  // The signing secret (`whsec_...`) of Clerk's webhook for session.ended,
  // session.removed, session.revoked and user.deleted, sent to `/clerk`.
  CLERK_WEBHOOK_SECRET: t.string().optional(),
  // Managed tunnels: all six, or none. Tunnels are named after
  // TUNNEL_NAMESPACE, with hostnames `<namespace>-<hash>.<TUNNEL_BASE_DOMAIN>`.
  CLOUDFLARE_API_TOKEN: t.string().optional(),
  CLOUDFLARE_ACCOUNT_ID: t.string().optional(),
  CLOUDFLARE_ZONE_ID: t.string().optional(),
  TUNNEL_BASE_DOMAIN: t.string().optional(),
  TUNNEL_NAMESPACE: t.string().optional(),
  TUNNELS_PER_ACCOUNT: t.string().optional(),
  // The address deletion notices come from, on a Cloudflare Email Sending
  // domain. Sending also needs CLOUDFLARE_API_TOKEN (with Email Sending Write)
  // and CLOUDFLARE_ACCOUNT_ID.
  DELETION_NOTICE_FROM: t.string().optional(),
  // T3 Chat (https://t3.chat unless T3CHAT_URL says otherwise) and the secret
  // it shares with T3 Code. With the secret set, a paid T3 Chat plan linked to
  // the account raises TUNNELS_PER_ACCOUNT. Starting a link also needs
  // CLERK_SECRET_KEY, to read the user's primary email.
  T3CHAT_URL: t.string().optional(),
  T3CHAT_LINK_SECRET: t.string().optional(),
  CLERK_SECRET_KEY: t.string().optional(),
  // Pushes: APNs (a .p8 key) and FCM (a service-account JSON) each turn on
  // with their key.
  APNS_TEAM_ID: t.string().optional(),
  APNS_KEY_ID: t.string().optional(),
  APNS_PRIVATE_KEY: t.string().optional(),
  APNS_BUNDLE_ID: t.string().optional(),
  APNS_ENVIRONMENT: t.enum("ApnsEnvironment", ["production", "sandbox"]).optional(),
  FCM_SERVICE_ACCOUNT: t.string().optional(),
  // Mobile crash and error reports (expo-observe), forwarded to Axiom: the
  // ingest token turns them on, with the dataset for each signal. With
  // MOBILE_SOURCEMAPS_R2_READ (the cloud stack's read credentials, as JSON) JS stacks
  // are symbolicated first.
  MOBILE_TELEMETRY_AXIOM_TOKEN: t.string().optional(),
  MOBILE_LOGS_DATASET: t.string().optional(),
  MOBILE_METRICS_DATASET: t.string().optional(),
  MOBILE_TRACES_DATASET: t.string().optional(),
  MOBILE_SOURCEMAPS_R2_READ: t.string().optional(),
  // The identity (hex) allowed to call `import_legacy`: the one running the
  // export from the Worker relay. Unset afterwards.
  MIGRATION_IMPORTER: t.string().optional(),
};

const spacetime = schema(
  {
    environment,
    environment_connection,
    environment_link,
    pending_link,
    agent_activity,
    push_device,
    push_card,
    push_card_job,
    push_delivery,
    environment_status,
    connect_request,
    ended_session,
    account,
    deleted_account,
    t3chat_unlink_job,
    deletion_notice,
    telemetry_rate,
    tunnel_limit,
    t3chat_plan,
    tunnel,
    tunnel_job,
    cloudflare_pause,
    hook_endpoint,
    held_hook,
    sweep_job,
    forget_job,
    legacy_link,
    legacy_claimed,
    legacy_import,
  },
  { env },
);
export default spacetime;

export type Ctx = ReducerCtx<InferSchema<typeof spacetime>>;
export type Env = Ctx["env"];
export type ReadCtx = Pick<ViewCtx<InferSchema<typeof spacetime>>, "db">;
export type EnvironmentRow = typeof environment.rowType.type;
export type TunnelRow = typeof tunnel.rowType.type;
export type ConnectRequestRow = typeof connect_request.rowType.type;
export type ActivityRow = typeof agent_activity.rowType.type;
export type PushDevice = typeof push_device.rowType.type;
export type PushDelivery = typeof push_delivery.rowType.type;

export const tunnelReady = (row: TunnelRow) => row.want === "up" && row.ready;

// The environments `owner` linked, each once; with `remote`, only through remote links.
export function linkedEnvironments(ctx: ReadCtx, owner: Identity, remote = false) {
  const envs = new Map<string, EnvironmentRow>();
  for (const link of ctx.db.environment_link.owner.filter(owner)) {
    const env = (!remote || link.remote) && ctx.db.environment.identity.find(link.environment);
    if (env) envs.set(env.identity.toHexString(), env);
  }
  return [...envs.values()];
}
