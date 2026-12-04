import { t } from "spacetimedb/server";
import type { Identity, Timestamp } from "spacetimedb";

import { endpointUrls } from "./cloudflare.ts";
import spacetime, {
  agent_activity,
  environment,
  environment_link,
  held_hook,
  linkedEnvironments,
  tunnelReady,
} from "./schema.ts";

// Per-client views: a client sees only environments it linked and their agents.
// Unlinking drops those rows from every subscribed device immediately.
// Index lookups, not query-builder views: see the README's constraints.
export const my_environments = spacetime.view(
  { name: "my_environments", public: true },
  t.array(environment.rowType),
  (ctx) => linkedEnvironments(ctx, ctx.sender),
);

// When the caller first linked each of its environments.
export const my_links = spacetime.view(
  { name: "my_links", public: true },
  t.array(t.object("MyLink", { environment: t.identity(), linked_at: t.timestamp() })),
  (ctx) => {
    const first = new Map<string, { environment: Identity; linked_at: Timestamp }>();
    for (const link of ctx.db.environment_link.owner.filter(ctx.sender)) {
      const seen = first.get(link.environment.toHexString());
      if (seen && seen.linked_at.microsSinceUnixEpoch <= link.created_at.microsSinceUnixEpoch) {
        continue;
      }
      first.set(link.environment.toHexString(), {
        environment: link.environment,
        linked_at: link.created_at,
      });
    }
    return [...first.values()];
  },
);

export const my_agent_activity = spacetime.view(
  { name: "my_agent_activity", public: true },
  t.array(agent_activity.rowType),
  (ctx) =>
    linkedEnvironments(ctx, ctx.sender).flatMap((env) =>
      Array.from(ctx.db.agent_activity.environment.filter(env.identity)),
    ),
);

// The environment's own links, so it can sync the moment a client accepts.
export const environment_links = spacetime.view(
  { name: "environment_links", public: true },
  t.array(environment_link.rowType),
  (ctx) => Array.from(ctx.db.environment_link.environment.filter(ctx.sender)),
);

// The caller's phones, without their tokens or account ids.
export const my_push_devices = spacetime.view(
  { name: "my_push_devices", public: true },
  t.array(
    t.object("MyPushDevice", {
      device_id: t.string(),
      platform: t.string(),
      label: t.string(),
      live_activities_enabled: t.bool(),
      has_live_activity: t.bool(),
      updated_at: t.timestamp(),
      push_notifications: t.bool(), // notification permission, so it gets alerts
      app_version: t.string(),
      os_version: t.string(),
    }),
  ),
  (ctx) =>
    Array.from(ctx.db.push_device.owner.filter(ctx.sender), (device) => ({
      device_id: device.device_id,
      platform: device.platform,
      label: device.label,
      live_activities_enabled: device.live_activities_enabled,
      has_live_activity: Boolean(ctx.db.push_card.device_key.find(device.key)?.activity_token),
      updated_at: device.updated_at,
      push_notifications: device.push_token !== "",
      app_version: device.app_version,
      os_version: device.os_version,
    })),
);

// The calling environment's tunnel. It runs cloudflared with the connector
// token once `ready`; `error` says why the last attempt failed. A `released`
// tunnel (on shutdown, or by `sweep`) comes back with `request_tunnel`.
export const my_tunnel = spacetime.view(
  { name: "my_tunnel", public: true },
  t.array(
    t.object("EnvironmentTunnel", {
      hostname: t.string(),
      connector_token: t.string(),
      ready: t.bool(),
      error: t.string(),
      released: t.bool(),
      off: t.bool(), // remote access turned off
    }),
  ),
  (ctx) => {
    const row = ctx.db.tunnel.environment.find(ctx.sender);
    if (!row || row.want === "gone") return [];
    return [
      {
        hostname: row.hostname,
        connector_token: row.connector_token,
        ready: tunnelReady(row),
        error: row.error,
        released: row.want !== "up",
        off: row.want === "off",
      },
    ];
  },
);

// The Clerk subjects of the accounts linked to the calling environment. The
// `remote` ones may connect, and it checks connect requests against them.
export const environment_accounts = spacetime.view(
  { name: "environment_accounts", public: true },
  t.array(t.object("EnvironmentAccount", { subject: t.string(), remote: t.bool() })),
  (ctx) => {
    const remoteBySubject = new Map<string, boolean>();
    for (const link of ctx.db.environment_link.environment.filter(ctx.sender)) {
      const linked = ctx.db.account.identity.find(link.owner);
      if (linked) {
        remoteBySubject.set(linked.subject, link.remote || !!remoteBySubject.get(linked.subject));
      }
    }
    return Array.from(remoteBySubject, ([subject, remote]) => ({ subject, remote }));
  },
);

// How to reach the environments the caller may connect to with remote access
// on, including ones whose tunnel is released until they come back (it keeps
// its hostname). `my_environment_status` says which are reachable now.
export const my_environment_endpoints = spacetime.view(
  { name: "my_environment_endpoints", public: true },
  t.array(
    t.object("MyEnvironmentEndpoint", {
      environment: t.identity(),
      http_base_url: t.string(),
      ws_base_url: t.string(),
      provider_kind: t.string(),
    }),
  ),
  (ctx) =>
    linkedEnvironments(ctx, ctx.sender, true).flatMap((env) => {
      const row = ctx.db.tunnel.environment.find(env.identity);
      return row && (row.want === "up" || row.want === "released")
        ? [
            {
              environment: env.identity,
              ...endpointUrls(row.hostname),
              provider_kind: "cloudflare_tunnel",
            },
          ]
        : [];
    }),
);

// What the environments the caller may connect to last reported, and whether
// they are reachable now: connected here, with a ready tunnel whose connector
// is up.
export const my_environment_status = spacetime.view(
  { name: "my_environment_status", public: true },
  t.array(
    t.object("EnvironmentReachability", {
      environment: t.identity(),
      online: t.bool(),
      descriptor: t.string(),
      updated_at: t.timestamp(),
    }),
  ),
  (ctx) =>
    linkedEnvironments(ctx, ctx.sender, true).flatMap((env) => {
      const status = ctx.db.environment_status.environment.find(env.identity);
      if (!status) return [];
      const row = ctx.db.tunnel.environment.find(env.identity);
      return [
        {
          environment: env.identity,
          online: env.online && status.tunnel_connected && !!row && tunnelReady(row),
          descriptor: status.descriptor,
          updated_at: status.updated_at,
        },
      ];
    }),
);

// Connect requests addressed to the calling environment that await an answer.
export const incoming_connect_requests = spacetime.view(
  { name: "incoming_connect_requests", public: true },
  t.array(
    t.object("IncomingConnectRequest", {
      id: t.u64(),
      subject: t.string(),
      thumbprint: t.string(),
    }),
  ),
  (ctx) =>
    Array.from(ctx.db.connect_request.machine.filter(ctx.sender))
      .filter((row) => !row.credential)
      .map(({ id, subject, thumbprint }) => ({ id, subject, thumbprint })),
);

// Answered connect requests of the caller. Every device of an account shares
// its identity, so each finds its own by `nonce`; a credential only works
// with the private key of the device that asked.
export const my_connect_answers = spacetime.view(
  { name: "my_connect_answers", public: true },
  t.array(
    t.object("ConnectAnswer", {
      id: t.u64(),
      nonce: t.string(),
      credential: t.string(),
    }),
  ),
  (ctx) =>
    Array.from(ctx.db.connect_request.requester.filter(ctx.sender))
      .filter((row) => row.credential)
      .map(({ id, nonce, credential }) => ({ id, nonce, credential })),
);

// The caller's webhook endpoint while it is linked; without a link, requests
// to it are refused.
export const my_hook_endpoint = spacetime.view(
  { name: "my_hook_endpoint", public: true },
  t.array(t.object("EnvironmentHookEndpoint", { key: t.string(), hold: t.bool() })),
  (ctx) => {
    const row = ctx.db.hook_endpoint.environment.find(ctx.sender);
    if (!row || ctx.db.environment_link.environment.filter(ctx.sender).next().done) return [];
    return [{ key: row.key, hold: row.hold }];
  },
);

// Webhook requests waiting for the caller.
export const my_held_hooks = spacetime.view(
  { name: "my_held_hooks", public: true },
  t.array(held_hook.rowType),
  (ctx) => Array.from(ctx.db.held_hook.environment.filter(ctx.sender)),
);
