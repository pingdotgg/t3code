// What removing links and deleting an account leave behind, shared by the
// reducers that unlink and Clerk's `user.deleted` webhook.
import { Identity, ScheduleAt } from "spacetimedb";

import { identityHexFromClaims } from "./legacy.ts";
import type { Ctx, TunnelRow } from "./schema.ts";

// Call after removing links. Without an account that may connect, nobody can
// use the tunnel, so it goes. With no links at all, the environment also
// loses its published agents and its open offer. Its registration stays, so
// it can be linked again without reconnecting.
export function afterUnlink(ctx: Ctx, env: Identity) {
  const row = ctx.db.tunnel.environment.find(env);
  const reachable = Array.from(ownersOf(ctx, env, true)).some((owner) =>
    ctx.db.account.identity.find(owner),
  );
  if (row && row.want !== "gone" && !reachable) {
    wantTunnel(ctx, row, { want: "gone", ready: false, connector_token: "" });
  }
  if (!ctx.db.environment_link.environment.filter(env).next().done) return;
  ctx.db.pending_link.environment.delete(env);
  ctx.db.agent_activity.environment.delete(env);
  ctx.db.held_hook.environment.delete(env);
  // Holding stores request bodies for an account; a relink must opt in again.
  const endpoint = ctx.db.hook_endpoint.environment.find(env);
  if (endpoint?.hold) ctx.db.hook_endpoint.environment.update({ ...endpoint, hold: false });
}

// Keeps one pending tunnel job per environment, due no later than `at`.
export function scheduleTunnelJob(ctx: Ctx, env: Identity, at: bigint, attempt = 1) {
  const pending = ctx.db.tunnel_job.environment.find(env);
  if (pending) {
    const due = pending.scheduled_at.tag === "Time" ? pending.scheduled_at.value : null;
    if (due && due.microsSinceUnixEpoch <= at) return;
    ctx.db.tunnel_job.scheduled_id.delete(pending.scheduled_id);
  }
  ctx.db.tunnel_job.insert({
    scheduled_id: 0n,
    scheduled_at: ScheduleAt.time(at),
    environment: env,
    attempt,
  });
}

// Records a new request for the environment's tunnel, clearing the last one's
// error, and wakes its job. While a job holds the lease, or the settle window
// after it, the wake-up waits that out.
export function wantTunnel(ctx: Ctx, row: TunnelRow, changes: Partial<TunnelRow>) {
  const generation = row.generation + 1n;
  ctx.db.tunnel.environment.update({ ...row, error: "", ...changes, generation });
  const now = ctx.timestamp.microsSinceUnixEpoch;
  const leased = row.busy_until.microsSinceUnixEpoch;
  scheduleTunnelJob(ctx, row.environment, leased > now ? leased : now);
}

// The identities linked to an environment, or with `remote` only those that
// may connect to it. An identity holds one link per session, so this dedupes.
export function ownersOf(ctx: Ctx, env: Identity, remote = false) {
  const owners = new Map<string, Identity>();
  for (const link of ctx.db.environment_link.environment.filter(env)) {
    if (!remote || link.remote) owners.set(link.owner.toHexString(), link.owner);
  }
  return owners.values();
}

export function dropDevice(ctx: Ctx, deviceKey: string) {
  ctx.db.push_device.key.delete(deviceKey);
  ctx.db.push_card.device_key.delete(deviceKey);
}

/**
 * Deletes what T3 Connect keeps for a Clerk user Clerk deleted, and records the
 * deletion, which refuses the user's tokens from then on. Safe to repeat.
 * `issuer` is CLERK_ISSUER; `unlinkT3Chat` when T3 Chat linking is configured.
 */
export function deleteAccount(
  ctx: Ctx,
  subject: string,
  issuer: string | undefined,
  unlinkT3Chat: boolean,
) {
  if (!ctx.db.deleted_account.subject.find(subject)) {
    ctx.db.deleted_account.insert({ subject, deleted_at: ctx.timestamp });
  }
  ctx.db.tunnel_limit.subject.delete(subject);
  ctx.db.t3chat_plan.subject.delete(subject);
  if (unlinkT3Chat && !ctx.db.t3chat_unlink_job.subject.find(subject)) {
    ctx.db.t3chat_unlink_job.insert({
      scheduled_id: 0n,
      scheduled_at: ScheduleAt.time(ctx.timestamp.microsSinceUnixEpoch),
      subject,
    });
  }
  // Without an issuer no account signed in, so nothing else is theirs.
  if (!issuer) return;
  const identity = Identity.fromString(identityHexFromClaims(issuer, subject));
  // First, so its environments stop counting it as an account that may connect.
  ctx.db.account.identity.delete(identity);
  const environments = new Map<string, Identity>();
  for (const link of Array.from(ctx.db.environment_link.owner.filter(identity))) {
    environments.set(link.environment.toHexString(), link.environment);
    ctx.db.environment_link.id.delete(link.id);
  }
  for (const env of environments.values()) afterUnlink(ctx, env);
  for (const device of Array.from(ctx.db.push_device.owner.filter(identity))) {
    for (const delivery of Array.from(ctx.db.push_delivery.device_key.filter(device.key))) {
      ctx.db.push_delivery.scheduled_id.delete(delivery.scheduled_id);
    }
    ctx.db.push_card_job.device_key.delete(device.key);
    dropDevice(ctx, device.key);
  }
  ctx.db.connect_request.requester.delete(identity);
  ctx.db.legacy_link.owner.delete(identity);
}
