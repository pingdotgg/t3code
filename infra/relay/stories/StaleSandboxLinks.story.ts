import { describe, expect, it, vi } from "@effect/vitest";
import { sandboxNameFromLabel } from "@t3tools/contracts/sandbox";
import { and, eq } from "drizzle-orm";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";

import { SERVICE_LINK_FOR_HEADER, SERVICE_LINK_TOKEN_PREFIX } from "../src/auth/ServiceLink.ts";
import * as StaleSandboxLinks from "../src/environments/StaleSandboxLinks.ts";
import * as RelaySchema from "../src/persistence/schema.ts";
import * as Crypto from "../testkit/story/Crypto.ts";
import * as Story from "../testkit/story/Story.ts";

const START = "2026-12-01T12:00:00.000Z";
const SERVICE_SECRET = "story-service-link-secret-0123456789abcdef";
const SANDBOX_EMAIL = "maker@example.test";
const links = RelaySchema.relayEnvironmentLinks;
const SANDBOX_LINK_FLAGS = {
  notificationsEnabled: true,
  liveActivitiesEnabled: true,
  managedTunnelsEnabled: true,
} as const;
const challengeBody = JSON.stringify(SANDBOX_LINK_FLAGS);
const linkBody = (proof: string) => JSON.stringify({ proof, ...SANDBOX_LINK_FLAGS });

const serviceLinkConfig = {
  serviceLink: { secret: Redacted.make(SERVICE_SECRET), users: [SANDBOX_EMAIL] },
  sandboxLinkRetentionDays: 3,
} as const;

/** Clerk's user lookup, the one call a service link makes outside the relay. */
const withClerkUser = <A, E, R>(userId: string, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
        const url = input instanceof Request ? input.url : String(input);
        return url.startsWith("https://api.clerk.com/v1/users")
          ? Promise.resolve(Response.json([{ id: userId }]))
          : Promise.reject(new Error(`unexpected fetch ${url}`));
      }),
    ),
    () => effect,
    (spy) => Effect.sync(() => spy.mockRestore()),
  );

/** What sbxctl's S3 plugin does: challenge and link with the relay's link secret. */
const linkAsSandbox = (user: Story.UserRef, host: Story.HostRef): Story.StoryStep =>
  Story.do(`sbxctl links ${host.id} for ${user.userId}`, (state) =>
    Effect.gen(function* () {
      const headers = {
        authorization: `Bearer ${SERVICE_LINK_TOKEN_PREFIX}${SERVICE_SECRET}`,
        [SERVICE_LINK_FOR_HEADER]: SANDBOX_EMAIL,
        "content-type": "application/json",
      };
      const challenged = yield* state.http("POST", "/v1/client/environment-link-challenges", {
        headers,
        body: challengeBody,
      });
      expect(challenged.status).toBe(200);
      const proof = yield* Crypto.signLinkProof({
        host: state.ensureHost(host),
        challenge: (challenged.body as { readonly challenge: string }).challenge,
        nowSeconds: yield* state.nowSeconds,
        label: host.label,
      });
      const linked = yield* state.http("POST", "/v1/client/environment-links", {
        headers,
        body: linkBody(proof),
      });
      expect(linked.status).toBe(200);
      yield* state.recordLinkResponse(user, host, linked);
    }),
  );

/** What sbxctl asks on a wake: whether the relay still holds the sandbox's link. */
const expectSandboxLinkStatus = (host: Story.HostRef, linked: boolean): Story.StoryStep =>
  Story.do(`sbxctl sees ${host.id} as ${linked ? "linked" : "unlinked"}`, (state) =>
    Effect.gen(function* () {
      const res = yield* state.http("GET", `/v1/client/environment-links/${host.id}`, {
        headers: {
          authorization: `Bearer ${SERVICE_LINK_TOKEN_PREFIX}${SERVICE_SECRET}`,
          [SERVICE_LINK_FOR_HEADER]: SANDBOX_EMAIL,
        },
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ linked });
    }),
  );

const readLink = (state: Story.StoryState, user: Story.UserRef, host: Story.HostRef) =>
  Effect.promise(() =>
    state.ctx.db
      .select({
        linkKind: links.linkKind,
        lastUsedAt: links.lastUsedAt,
        revokedAt: links.revokedAt,
      })
      .from(links)
      .where(and(eq(links.userId, user.userId), eq(links.environmentId, host.id))),
  ).pipe(Effect.map((rows) => rows[0]));

const expectLink = (
  user: Story.UserRef,
  host: Story.HostRef,
  expected: { readonly linkKind: RelaySchema.RelayEnvironmentLinkKind; readonly active: boolean },
) =>
  Story.expect(
    `${host.id} is ${expected.active ? "an active" : "a revoked"} ${expected.linkKind} link`,
    (state) =>
      readLink(state, user, host).pipe(
        Effect.map((row) => {
          expect(row?.linkKind).toBe(expected.linkKind);
          expect(row?.revokedAt === null).toBe(expected.active);
        }),
      ),
  );

describe("Spec: unused sandbox links are unlinked; manual links never are", () => {
  it.effect("classifies, sweeps after the retention window, frees the slot, and re-pairs", () => {
    const story = Story.make({
      name: "stale-sandbox-links",
      startTime: START,
      config: { ...serviceLinkConfig, sandboxLinkCleanupMode: "enabled" },
    });
    const alice = Story.User.ref("user_sandbox_maker");
    const idle = Story.Host.ref("env-sbx-idle", { label: "sbx-idle-otter" });
    const busy = Story.Host.ref("env-sbx-busy", { label: "sbx-busy-otter" });
    // Labelled like a sandbox, but linked by hand: only who linked it decides.
    const laptop = Story.Host.ref("env-laptop", { label: "sbx-laptop" });
    let idleTunnelId = "";

    return withClerkUser(
      alice.userId,
      story(
        Story.User.exists(alice),
        linkAsSandbox(alice, idle),
        linkAsSandbox(alice, busy),
        Story.User.link(alice, laptop),
        expectLink(alice, idle, { linkKind: "sandbox", active: true }),
        expectLink(alice, busy, { linkKind: "sandbox", active: true }),
        expectLink(alice, laptop, { linkKind: "manual", active: true }),
        expectSandboxLinkStatus(idle, true),
        Story.do("record the idle sandbox's tunnel", (state) => {
          idleTunnelId = state.getLinkedHost(idle).tunnelId!;
        }),

        // A connect the environment answers is use.
        Story.advance("2 days"),
        Story.User.connect(alice, busy),
        Story.ok(),

        // Inside the window nothing goes, however old the manual link.
        Story.advance("1 day"),
        Story.cron(),
        expectLink(alice, idle, { linkKind: "sandbox", active: true }),

        Story.advance("1 minute"),
        Story.cron(),
        expectLink(alice, idle, { linkKind: "sandbox", active: false }),
        expectLink(alice, busy, { linkKind: "sandbox", active: true }),
        expectLink(alice, laptop, { linkKind: "manual", active: true }),
        expectSandboxLinkStatus(idle, false),
        expectSandboxLinkStatus(busy, true),
        Story.expect("the idle sandbox's tunnel, DNS and credentials are gone", (state) =>
          Effect.gen(function* () {
            expect(state.ctx.cloudflare.tunnels.get(idleTunnelId)?.deletedAt).not.toBeNull();
            const allocations = yield* Effect.promise(() =>
              state.ctx.db
                .select()
                .from(RelaySchema.relayManagedEndpointAllocations)
                .where(eq(RelaySchema.relayManagedEndpointAllocations.environmentId, idle.id)),
            );
            expect(allocations).toEqual([]);
            const credentials = yield* Effect.promise(() =>
              state.ctx.db
                .select({ revokedAt: RelaySchema.relayEnvironmentCredentials.revokedAt })
                .from(RelaySchema.relayEnvironmentCredentials)
                .where(eq(RelaySchema.relayEnvironmentCredentials.environmentId, idle.id)),
            );
            expect(credentials.length).toBeGreaterThan(0);
            expect(credentials.every((row) => row.revokedAt !== null)).toBe(true);
          }),
        ),
        // The tunnel meter counts the account's listed tunnel environments.
        Story.User.listEnvironments(alice),
        Story.response("only the used sandbox and the manual link are listed", (res) => {
          const listed = (
            res.body as { readonly environments: ReadonlyArray<{ readonly environmentId: string }> }
          ).environments.map((environment) => environment.environmentId);
          expect(listed.toSorted()).toEqual([laptop.id, busy.id].toSorted());
        }),
        Story.User.connect(alice, idle, { dpop: Story.Dpop.ref("after-sweep") }),
        Story.status(403),

        // Pairing again starts a fresh window.
        linkAsSandbox(alice, idle),
        expectLink(alice, idle, { linkKind: "sandbox", active: true }),
        expectSandboxLinkStatus(idle, true),
        Story.cron(),
        expectLink(alice, idle, { linkKind: "sandbox", active: true }),
        Story.User.connect(alice, idle, { dpop: Story.Dpop.ref("after-sweep") }),
        Story.ok(),
      ),
    );
  });

  it.effect("only reports in dry-run", () => {
    const story = Story.make({
      name: "stale-sandbox-links-dry-run",
      startTime: START,
      config: { ...serviceLinkConfig, sandboxLinkCleanupMode: "dry-run" },
    });
    const alice = Story.User.ref("user_sandbox_dry_run");
    const box = Story.Host.ref("env-sbx-dry-run", { label: "sbx-dry" });

    return withClerkUser(
      alice.userId,
      story(
        Story.User.exists(alice),
        linkAsSandbox(alice, box),
        Story.advance("4 days"),
        Story.do("sweep", ({ ctx }) =>
          ctx.run(StaleSandboxLinks.StaleSandboxLinks.use((sweeper) => sweeper.sweep)).pipe(
            Effect.map((result) => {
              expect(result).toMatchObject({ mode: "dry-run", stale: 1, unlinked: 0 });
            }),
          ),
        ),
        expectLink(alice, box, { linkKind: "sandbox", active: true }),
      ),
    );
  });

  it.effect("backfills existing links as sandboxes only by the shared sbx label", () => {
    const story = Story.make({ name: "stale-sandbox-links-backfill", startTime: START });
    interface LegacyLink {
      readonly id: string;
      readonly label: string;
      readonly kind: RelaySchema.RelayEnvironmentLinkKind;
      readonly providerKind?: string;
      readonly createdByDeviceId?: string;
      readonly revokedAt?: string;
    }
    // Every eligible label agrees with sandboxNameFromLabel; the rest are kept manual by the other rules.
    const legacy: ReadonlyArray<LegacyLink> = [
      { id: "dash", label: "sbx-brave-otter", kind: "sandbox" },
      { id: "space", label: "  SBX brave otter ", kind: "sandbox" },
      { id: "bare-prefix", label: "sbx-", kind: "manual" },
      { id: "no-separator", label: "sbxotter", kind: "manual" },
      { id: "machine", label: "Julius's MacBook", kind: "manual" },
      { id: "phone-linked", label: "sbx-otter", kind: "manual", createdByDeviceId: "phone-1" },
      { id: "no-tunnel", label: "sbx-otter", kind: "manual", providerKind: "manual" },
      { id: "revoked", label: "sbx-otter", kind: "manual", revokedAt: START },
    ];

    return story(
      Story.do("insert links from before the migration and run its backfill", ({ ctx }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const migration = yield* fs.readFileString(
            yield* path.fromFileUrl(
              new URL(
                "../migrations/postgres/20261224043139_sandbox_link_sweep/migration.sql",
                import.meta.url,
              ),
            ),
          );
          yield* Effect.promise(() =>
            ctx.db.insert(links).values(
              legacy.map((row) => ({
                userId: "user_backfill",
                environmentId: row.id,
                environmentLabel: row.label,
                environmentPublicKey: `key-${row.id}`,
                endpointHttpBaseUrl: "https://example.test",
                endpointWsBaseUrl: "wss://example.test",
                endpointProviderKind: row.providerKind ?? "cloudflare_tunnel",
                managedTunnelsEnabled: true,
                createdByDeviceId: row.createdByDeviceId ?? null,
                revokedAt: row.revokedAt ?? null,
                createdAt: START,
                updatedAt: START,
              })),
            ),
          );
          // Its data statements are idempotent; the schema ones already ran.
          for (const statement of migration.split("--> statement-breakpoint")) {
            if (/^\s*(--[^\n]*\n\s*)*UPDATE/u.test(statement)) {
              yield* Effect.promise(() => ctx.pg.exec(statement));
            }
          }
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
      Story.expect("sandbox only for an eligible link the shared parser names", ({ ctx }) =>
        Effect.promise(() =>
          ctx.db
            .select({
              id: links.environmentId,
              linkKind: links.linkKind,
              lastUsedAt: links.lastUsedAt,
            })
            .from(links)
            .where(eq(links.userId, "user_backfill")),
        ).pipe(
          Effect.map((stored) => {
            const byId = new Map(stored.map((row) => [row.id, row]));
            for (const row of legacy) {
              expect([row.id, byId.get(row.id)?.linkKind]).toEqual([row.id, row.kind]);
              const eligible =
                row.providerKind === undefined &&
                row.createdByDeviceId === undefined &&
                row.revokedAt === undefined;
              if (eligible) {
                expect(row.kind === "sandbox").toBe(sandboxNameFromLabel(row.label) !== null);
              }
              // Active links start their window at the migration; revoked ones stay unrecorded.
              expect(byId.get(row.id)?.lastUsedAt === null).toBe(row.revokedAt !== undefined);
            }
          }),
        ),
      ),
    );
  });
});
