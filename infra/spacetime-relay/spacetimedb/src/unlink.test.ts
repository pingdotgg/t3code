import { Identity, ScheduleAt, Timestamp } from "spacetimedb";
import { createModuleTestHarness, TestAuth } from "spacetimedb/server/test-utils";
import { describe, expect, it } from "vite-plus/test";

import * as relayModule from "./index.ts";
import { identityHexFromClaims } from "./legacy.ts";
import spacetime, { type Ctx } from "./schema.ts";
import { deleteAccount } from "./unlink.ts";

const ISSUER = "https://clerk.test";
const accountOf = (subject: string) => Identity.fromString(identityHexFromClaims(ISSUER, subject));
const deleted = accountOf("user_deleted");
const kept = accountOf("user_kept");
// The deleted account's own machine, and one it shares with another account.
const own = new Identity(11n);
const shared = new Identity(12n);

function seed(ctx: Ctx) {
  for (const [identity, subject] of [
    [deleted, "user_deleted"],
    [kept, "user_kept"],
  ] as const) {
    ctx.db.account.insert({ identity, issuer: ISSUER, subject });
  }
  const links = [
    [deleted, own],
    [deleted, shared],
    [kept, shared],
  ] as const;
  for (const [owner, environment] of links) {
    ctx.db.environment_link.insert({
      id: 0n,
      owner,
      environment,
      created_at: ctx.timestamp,
      session: "",
      remote: true,
    });
  }
  for (const environment of [own, shared]) {
    const hex = environment.toHexString();
    ctx.db.environment.insert({
      identity: environment,
      environment_id: hex,
      label: hex,
      online: true,
      last_seen_at: ctx.timestamp,
    });
    ctx.db.tunnel.insert({
      environment,
      hostname: `${hex}.tunnels.test`,
      tunnel_name: hex,
      origin_port: 3773,
      want: "up",
      generation: 1n,
      tunnel_id: `tunnel-${hex}`,
      dns_record_id: `dns-${hex}`,
      connector_token: "token",
      ready: true,
      error: "",
      busy_until: Timestamp.UNIX_EPOCH,
      origin_host: "127.0.0.1",
    });
    ctx.db.agent_activity.insert({
      key: `${hex}/thread`,
      environment,
      thread_id: "thread",
      project_title: "t3code",
      thread_title: "Thread",
      phase: "running",
      headline: "",
      detail: undefined,
      model_title: "",
      deep_link: "/",
      updated_at: ctx.timestamp,
    });
  }
  const deviceKey = `${deleted.toHexString()}/phone`;
  ctx.db.push_device.insert({
    key: deviceKey,
    owner: deleted,
    device_id: "phone",
    account_id: "user_deleted",
    platform: "ios",
    push_token: "push-token",
    bundle_id: "",
    aps_environment: "",
    label: "Phone",
    updated_at: ctx.timestamp,
    live_activities_enabled: true,
    app_version: "",
    os_version: "",
  });
  ctx.db.push_delivery.insert({
    scheduled_id: 0n,
    scheduled_at: ScheduleAt.interval(1_000_000n),
    device_key: deviceKey,
    push_token: "push-token",
    attempt: 1,
    kind: "finished",
    activity_keys: [],
    alert_id: "",
  });
  ctx.db.push_card_job.insert({
    scheduled_id: 0n,
    scheduled_at: ScheduleAt.interval(1_000_000n),
    device_key: deviceKey,
    attempt: 1,
  });
  ctx.db.connect_request.insert({
    id: 0n,
    machine: shared,
    requester: deleted,
    subject: "user_deleted",
    nonce: "nonce",
    thumbprint: "thumbprint",
    expires_at: ctx.timestamp,
    credential: "",
  });
  ctx.db.tunnel_limit.insert({ subject: "user_deleted", max_tunnels: 5 });
  ctx.db.t3chat_plan.insert({ subject: "user_deleted", plan: "pro", checked_at: ctx.timestamp });
  ctx.db.legacy_link.insert({ id: 0n, public_key: "ab", owner: deleted, remote: true });
}

describe("deleteAccount", () => {
  it("deletes what T3 Connect keeps for the user and records the deletion", () => {
    const test = createModuleTestHarness(spacetime, relayModule);
    test.withReducerTx(TestAuth.internal(), (ctx) => {
      seed(ctx);
      deleteAccount(ctx, "user_deleted", ISSUER, true);
    });
    const { db } = test;

    expect(db.deleted_account.subject.find("user_deleted")).toBeTruthy();
    expect(db.account.identity.find(deleted)).toBeNull();
    expect(Array.from(db.environment_link.owner.filter(deleted))).toEqual([]);
    expect(Array.from(db.push_device.owner.filter(deleted))).toEqual([]);
    expect(db.push_delivery.count()).toBe(0n);
    expect(db.push_card_job.count()).toBe(0n);
    expect(Array.from(db.connect_request.requester.filter(deleted))).toEqual([]);
    expect(db.tunnel_limit.subject.find("user_deleted")).toBeNull();
    expect(db.t3chat_plan.subject.find("user_deleted")).toBeNull();
    expect(Array.from(db.legacy_link.owner.filter(deleted))).toEqual([]);
    expect(db.t3chat_unlink_job.subject.find("user_deleted")).toBeTruthy();

    // Its own machine loses its tunnel and activity.
    expect(db.tunnel.environment.find(own)?.want).toBe("gone");
    expect(Array.from(db.agent_activity.environment.filter(own))).toEqual([]);
    // One still linked by another account keeps both.
    expect(db.tunnel.environment.find(shared)?.want).toBe("up");
    expect(Array.from(db.agent_activity.environment.filter(shared))).toHaveLength(1);
    expect(db.account.identity.find(kept)).toBeTruthy();
  });

  it("does nothing more when Clerk delivers the event again", () => {
    const test = createModuleTestHarness(spacetime, relayModule);
    test.withReducerTx(TestAuth.internal(), (ctx) => {
      seed(ctx);
      deleteAccount(ctx, "user_deleted", ISSUER, true);
    });
    const deletedAt = test.db.deleted_account.subject.find("user_deleted")?.deleted_at;
    test.withReducerTx(TestAuth.internal(), (ctx) =>
      deleteAccount(ctx, "user_deleted", ISSUER, true),
    );

    expect(test.db.deleted_account.subject.find("user_deleted")?.deleted_at).toEqual(deletedAt);
    expect(test.db.t3chat_unlink_job.count()).toBe(1n);
  });
});
