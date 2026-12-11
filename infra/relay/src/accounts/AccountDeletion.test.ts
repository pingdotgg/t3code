import type * as Cloudflare from "@alchemy.run/cloudflare";
import { describe, expect, it } from "@effect/vitest";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import { getTableName, type SQL, type Table } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as RelayTokens from "../auth/RelayTokens.ts";
import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import * as EnvironmentCredentials from "../environments/EnvironmentCredentials.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as EnvironmentWakeClient from "../environments/EnvironmentWakeClient.ts";
import * as SandboxEnsureQueue from "../environments/SandboxEnsureQueue.ts";
import * as SandboxWake from "../environments/SandboxWake.ts";
import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as HookInbox from "../hooks/HookInbox.ts";
import * as T3ChatAccounts from "../t3chat/T3ChatAccounts.ts";
import * as AccountDeletion from "./AccountDeletion.ts";
import * as AccountEmails from "./AccountEmails.ts";

const signingKey = new TextEncoder().encode("clerk-webhook-test-signing-key");
const signingSecret = `whsec_${Base64.encode(signingKey)}`;

const config = {
  clerkWebhookSigningSecret: Redacted.make(signingSecret),
  managedEndpointNamespace: "dev",
} as unknown as RelayConfiguration.RelayConfiguration["Service"];

const SIGNED_AT_SECONDS = 1_800_000_000;
const OWN_TUNNEL = "t3coderelay-managedendpoint-dev-0123456789abcdef";

const clerkRequest = Effect.fn(function* (
  event: unknown,
  options: { readonly key?: Uint8Array } = {},
) {
  const body = JSON.stringify(event);
  const id = "msg_test";
  const timestamp = String(SIGNED_AT_SECONDS);
  const mac = yield* Mac.Mac;
  const key = yield* Mac.key(Mac.hmacSha256, options.key ?? signingKey);
  const signature = yield* mac.sign(key, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
  return HttpServerRequest.fromWeb(
    new Request("https://relay.test/v1/webhooks/clerk", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "svix-id": id,
        "svix-timestamp": timestamp,
        "svix-signature": `v1,${Base64.encode(signature)}`,
      },
      body,
    }),
  );
});

describe("Clerk webhook", () => {
  it.effect("records a deletion only for a signed user.deleted event", () => {
    const requested: Array<string> = [];
    const respond = (request: ReturnType<typeof clerkRequest>) =>
      request.pipe(
        Effect.flatMap(AccountDeletion.handleClerkWebhook),
        Effect.map((response) => response.status),
      );
    return Effect.gen(function* () {
      yield* TestClock.setTime(SIGNED_AT_SECONDS * 1_000);
      const userDeleted = { type: "user.deleted", data: { id: "user_1", deleted: true } };
      expect(
        yield* respond(
          clerkRequest(userDeleted, { key: new TextEncoder().encode("some-other-signing-key") }),
        ),
      ).toBe(401);
      expect(yield* respond(clerkRequest({ type: "user.created", data: { id: "user_2" } }))).toBe(
        200,
      );
      expect(requested).toEqual([]);
      expect(yield* respond(clerkRequest(userDeleted))).toBe(200);
      const withUser = {
        type: "user.deleted",
        data: {
          id: "user_3",
          deleted: true,
          object: "user",
          user: {
            id: "user_3",
            primary_email_address_id: "idn_primary",
            email_addresses: [
              { id: "idn_other", email_address: "other@example.com" },
              { id: "idn_primary", email_address: "primary@example.com" },
            ],
          },
        },
      };
      expect(yield* respond(clerkRequest(withUser))).toBe(200);
      expect(requested).toEqual(["user_1", "user_3 primary@example.com"]);
    }).pipe(
      Effect.provideService(RelayConfiguration.RelayConfiguration, config),
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(AccountDeletion.AccountDeletion, {
            request: ({ userId, notifyEmail }) =>
              Effect.sync(
                () => void requested.push([userId, notifyEmail].filter(Boolean).join(" ")),
              ),
          }),
          Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
          SandboxEnsureQueue.layerNoop,
        ),
      ),
    );
  });
});

describe("Clerk webhook on a relay that runs sandboxes", () => {
  it.effect("queues a new account's sandbox, which the consumer ensures once", () => {
    const queued: Array<unknown> = [];
    const ensured: Array<unknown> = [];
    const outcomes: Array<string> = [];
    const state = { linked: false, ensureFails: false, deleted: false };
    const message = (body: unknown): Cloudflare.Queues.Message<unknown> => ({
      id: `msg_${outcomes.length}`,
      body,
      timestamp: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
      attempts: 1,
      ack: () => void outcomes.push("ack"),
      retry: () => void outcomes.push("retry"),
    });
    const consume = (body: unknown) => SandboxEnsureQueue.processMessage(message(body));
    return Effect.gen(function* () {
      yield* TestClock.setTime(SIGNED_AT_SECONDS * 1_000);
      // A user created without an organization skips proactive pre-provisioning cleanly.
      const withoutOrg = { type: "user.created", data: { id: "user_no_org", object: "user" } };
      const noOrgStatus = yield* clerkRequest(withoutOrg).pipe(
        Effect.flatMap(AccountDeletion.handleClerkWebhook),
        Effect.map((response) => response.status),
      );
      expect(noOrgStatus).toBe(200);
      expect(queued).toEqual([]);

      const created = {
        type: "user.created",
        data: {
          id: "user_new",
          object: "user",
          organization_memberships: [{ organization: { id: "org_acme" } }],
        },
      };
      const status = yield* clerkRequest(created).pipe(
        Effect.flatMap(AccountDeletion.handleClerkWebhook),
        Effect.map((response) => response.status),
      );
      expect(status).toBe(200);
      expect(queued).toEqual([{ userId: "user_new", orgId: "org_acme" }]);

      // The sandbox is the account's own, so it links with a grant for its environment alone.
      yield* consume(queued[0]);
      expect(ensured).toEqual([
        {
          userId: "user_new",
          orgId: "org_acme",
          linkGrant: `grant:user_new:${sandboxEnvironmentIdForUser("user_new")}`,
        },
      ]);
      expect(outcomes).toEqual(["ack"]);

      // A failed ensure goes back to the queue, which retries it and then dead-letters it.
      state.ensureFails = true;
      yield* consume(queued[0]);
      expect(outcomes).toEqual(["ack", "retry"]);

      // Once the app has linked the sandbox, a late delivery has nothing to do.
      state.linked = true;
      yield* consume(queued[0]);
      expect(ensured).toHaveLength(2);
      expect(outcomes).toEqual(["ack", "retry", "ack"]);

      // A job that outlives its account's deletion creates nothing.
      state.linked = false;
      state.deleted = true;
      yield* consume(queued[0]);
      expect(ensured).toHaveLength(2);
      expect(outcomes).toEqual(["ack", "retry", "ack", "ack"]);

      // A body that never decodes is dropped, not retried.
      yield* consume({ userId: "" });
      expect(ensured).toHaveLength(2);
      expect(outcomes).toEqual(["ack", "retry", "ack", "ack", "ack"]);
    }).pipe(
      Effect.provideService(RelayConfiguration.RelayConfiguration, config),
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(AccountDeletion.AccountDeletion, {}),
          Layer.succeed(RelayDb.RelayDb, {
            select: () => ({
              from: () => ({
                where: () => ({
                  limit: () => Effect.sync(() => (state.deleted ? [{ userId: "user_new" }] : [])),
                }),
              }),
            }),
          } as unknown as RelayDb.RelayDb["Service"]),
          Layer.succeed(SandboxEnsureQueue.SandboxEnsureQueue, {
            send: (job) => Effect.sync(() => void queued.push(job)),
          }),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {
            getForUser: ({ userId, environmentId }) =>
              Effect.sync(() => {
                expect(environmentId).toBe(sandboxEnvironmentIdForUser(userId));
                return state.linked
                  ? ({ environmentId } as EnvironmentLinks.RelayLinkedEnvironmentRecord)
                  : null;
              }),
          }),
          Layer.mock(RelayTokens.RelayTokens, {
            resolveDpopAccessTokenScopes: () => null,
            issueLinkChallenge: ({ userId, environmentId }) =>
              Effect.succeed(`grant:${userId}:${environmentId}`),
          }),
          Layer.mock(SandboxWake.SandboxWake, {
            ensureUnlinked: (request) =>
              Effect.suspend(() => {
                ensured.push(request);
                return state.ensureFails
                  ? Effect.fail(
                      new EnvironmentWakeClient.SandboxEnsureError({ reason: "timed_out" }),
                    )
                  : Effect.succeed({
                      status: "starting" as const,
                      environmentId: sandboxEnvironmentIdForUser("user_new"),
                    });
              }),
          }),
          Mac.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)),
        ),
      ),
    );
  });
});

const layerAccountDeletionTest = (fakeDb: RelayDb.RelayDb["Service"], calls: Array<string>) =>
  AccountDeletion.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(AccountEmails.AccountEmails, {
          sendDeletionNotice: ({ to }) =>
            to.startsWith("bounce")
              ? Effect.fail(new AccountEmails.AccountEmailFailed({ cause: new Error("rejected") }))
              : Effect.sync(() => void calls.push(`notice ${to}`)),
        }),
        Layer.succeed(RelayDb.RelayDb, fakeDb),
        Layer.succeed(RelayDb.RelayTransactions, { withTransaction: (effect) => effect }),
        Layer.succeed(RelayConfiguration.RelayConfiguration, config),
        Layer.mock(T3ChatAccounts.T3ChatAccounts, {
          available: true,
          getLink: () => Effect.succeed({} as never),
          unlink: ({ userId }) =>
            userId === "user_broken"
              ? Effect.fail(
                  new T3ChatAccounts.T3ChatRequestFailed({
                    operation: "unlink",
                    cause: new Error("unavailable"),
                  }),
                )
              : Effect.sync(() => void calls.push(`unlink-t3chat ${userId}`)),
        }),
        Layer.mock(EnvironmentLinks.EnvironmentLinks, {
          getForUser: () => Effect.succeed(null),
        }),
        Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
        Layer.mock(EnvironmentWakeClient.EnvironmentWakeClient, {
          deleteSandbox: ({ userId }) =>
            userId === "user_pending" || userId === "user_stuck"
              ? Effect.fail(
                  new EnvironmentWakeClient.SandboxEnsureError({ reason: "delete_pending" }),
                )
              : Effect.sync(() => void calls.push(`delete-sandbox ${userId}`)),
        }),
        Layer.mock(SandboxWake.SandboxWake, {
          clear: (userId) => Effect.sync(() => void calls.push(`clear-sandbox-wake ${userId}`)),
        }),
        Layer.mock(HookInbox.HookInbox, {
          clear: ({ endpointKey }) => Effect.sync(() => void calls.push(`clear ${endpointKey}`)),
        }),
        Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {
          prepareDeprovision: () => Effect.succeed(null),
          deprovision: ({ environmentId }) =>
            Effect.sync(() => {
              calls.push(`deprovision ${environmentId}`);
              return true;
            }),
        }),
      ),
    ),
  );

const dialect = new PgDialect();
const params = (condition: SQL | undefined) =>
  condition === undefined ? [] : dialect.sqlToQuery(condition).params;

describe("AccountDeletion", () => {
  it.effect(
    "tears down tunnels, locks each environment identity before deleting its rows, then deletes the sandbox",
    () => {
      const calls: Array<string> = [];
      let linksAtDelete: ReadonlyArray<{ environmentId: string; environmentPublicKey: string }> =
        [];
      const ownLinks = [
        { environmentId: "env-shared", environmentPublicKey: "key-b" },
        { environmentId: "env-own", environmentPublicKey: "key-a" },
      ];
      const fakeDb = {
        execute: (query: SQL) =>
          Effect.sync(() => {
            calls.push(`lock ${params(query).join(",")}`);
          }),
        select: () => ({
          from: (table: Table) => ({
            where: (condition: SQL | undefined) => {
              const name = getTableName(table);
              const rows = Effect.sync(() => {
                calls.push(`select ${name} ${params(condition).join(",")}`);
                if (name === "relay_environment_links") return ownLinks;
                // Teardown removed the allocation, so the remaining-allocation check finds none.
                return calls.some((call) => call.startsWith("deprovision"))
                  ? []
                  : [{ environmentId: "env-own", tunnelName: OWN_TUNNEL }];
              });
              // The per-identity check after the user's links are deleted: another account
              // still links env-shared under the same key.
              return Object.assign(rows, {
                limit: () =>
                  Effect.succeed(
                    params(condition).includes("env-shared")
                      ? [{ environmentId: "env-shared" }]
                      : [],
                  ),
              });
            },
          }),
        }),
        delete: (table: Table) => ({
          where: (condition: SQL | undefined) => {
            const done = Effect.sync(() => {
              calls.push(`delete ${getTableName(table)} ${params(condition).join(",")}`);
            });
            return Object.assign(done, {
              returning: () => Effect.as(done, linksAtDelete),
            });
          },
        }),
      } as unknown as RelayDb.RelayDb["Service"];

      linksAtDelete = ownLinks;
      return Effect.gen(function* () {
        const accounts = yield* AccountDeletion.AccountDeletion;
        yield* accounts.deleteAccount({ userId: "user_1" });
        expect(calls.filter((call) => !call.startsWith("select"))).toEqual([
          "delete relay_host_requests user_1",
          "clear 0123456789abcdef",
          "deprovision env-shared",
          "deprovision env-own",
          "lock env-own,key-a",
          "lock env-shared,key-b",
          "delete relay_environment_links user_1",
          "delete relay_environment_credentials env-own,key-a",
          "delete relay_agent_activity_rows env-own,key-a",
          "delete relay_live_activities user_1",
          "delete relay_mobile_devices user_1",
          "delete relay_delivery_attempts user_1",
          "delete relay_managed_tunnel_limits user_1",
          "unlink-t3chat user_1",
          "delete-sandbox user_1",
          "clear-sandbox-wake user_1",
        ]);

        // A link with a new key committed after the identities were read: the pass rolls back
        // before deleting anything it has not locked, and the next sweep starts over.
        calls.length = 0;
        linksAtDelete = [
          ...ownLinks,
          { environmentId: "env-own", environmentPublicKey: "key-new" },
        ];
        const failure = yield* Effect.flip(accounts.deleteAccount({ userId: "user_1" }));
        expect(failure.stage).toBe("delete-rows");
        expect(calls.filter((call) => call.startsWith("delete")).at(-1)).toBe(
          "delete relay_environment_links user_1",
        );
      }).pipe(Effect.provide(layerAccountDeletionTest(fakeDb, calls)));
    },
  );

  it.effect("keeps retrying a deletion until a pass succeeds after relay tokens expire", () => {
    const calls: Array<string> = [];
    const pending = [
      { userId: "user_settled", requestedAt: "2026-11-24T11:00:00.000Z", attempts: 0 },
      { userId: "user_fresh", requestedAt: "2026-11-24T11:59:00.000Z", attempts: 0 },
      { userId: "user_broken", requestedAt: "2026-11-24T11:00:00.000Z", attempts: 2 },
      { userId: "user_pending", requestedAt: "2026-11-24T11:59:00.000Z", attempts: 0 },
      { userId: "user_stuck", requestedAt: "2026-11-24T11:00:00.000Z", attempts: 0 },
    ];
    // processPending selects the pending deletions, then the notices to send.
    const selected = [pending, []];
    const fakeDb = {
      select: () => {
        const rows = selected.shift() ?? [];
        return {
          from: () => ({
            where: () =>
              Object.assign(Effect.succeed([]), {
                orderBy: () => ({ limit: () => Effect.succeed(rows) }),
              }),
          }),
        };
      },
      update: (table: Table) => ({
        set: (values: Record<string, unknown>) => ({
          where: (condition: SQL | undefined) => {
            const done = Effect.sync(() => {
              const action = "completedAt" in values ? "complete" : "retry";
              calls.push(`${action} ${getTableName(table)} ${params(condition).join(",")}`);
            });
            return Object.assign(done, { returning: () => Effect.succeed([]) });
          },
        }),
      }),
      delete: (table: Table) => ({
        where: (condition: SQL | undefined) => {
          const done = Effect.sync(() => {
            calls.push(`delete ${getTableName(table)} ${params(condition).join(",")}`);
          });
          return Object.assign(done, { returning: () => Effect.as(done, []) });
        },
      }),
    } as unknown as RelayDb.RelayDb["Service"];

    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-24T12:00:00.000Z"));
      const accounts = yield* AccountDeletion.AccountDeletion;
      expect(yield* accounts.processPending).toEqual({ completed: 1, failed: 2 });
      expect(calls).toContain("delete relay_mobile_devices user_fresh");
      expect(calls.filter((call) => call.includes("relay_account_deletions"))).toEqual([
        "complete relay_account_deletions user_settled",
        "retry relay_account_deletions user_broken",
        "retry relay_account_deletions user_stuck",
      ]);
    }).pipe(Effect.provide(layerAccountDeletionTest(fakeDb, calls)));
  });

  it.effect(
    "sends each deletion notice once, marks failures for retry, and gives up after a day",
    () => {
      const calls: Array<string> = [];
      const notices = [
        {
          userId: "user_done",
          completedAt: "2026-11-24T11:30:00.000Z",
          notifyEmail: "done@example.com",
        },
        {
          userId: "user_bounce",
          completedAt: "2026-11-24T11:30:00.000Z",
          notifyEmail: "bounce@example.com",
        },
      ];
      // processPending selects the pending deletions, then the notices to send.
      const selected = [[], notices];
      const fakeDb = {
        select: () => {
          const rows = selected.shift() ?? [];
          return {
            from: () => ({
              where: () =>
                Object.assign(Effect.succeed([]), {
                  orderBy: () => ({ limit: () => Effect.succeed(rows) }),
                }),
            }),
          };
        },
        update: () => ({
          set: (values: Record<string, unknown>) => ({
            where: (condition: SQL | undefined) =>
              Object.assign(
                Effect.sync(() => {
                  const action = "notifyFailedAt" in values ? "failed" : "clear";
                  calls.push(`${action} ${params(condition).join(",")}`);
                }),
                {
                  returning: () =>
                    Effect.sync(() => {
                      calls.push(`give up before ${params(condition).join(",")}`);
                      return [{ userId: "user_old" }];
                    }),
                },
              ),
          }),
        }),
      } as unknown as RelayDb.RelayDb["Service"];

      return Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-24T12:00:00.000Z"));
        const accounts = yield* AccountDeletion.AccountDeletion;
        yield* accounts.processPending;
        expect(calls).toEqual([
          "give up before 2026-11-23T12:00:00.000Z",
          "notice done@example.com",
          "clear user_done",
          "failed user_bounce",
        ]);
      }).pipe(Effect.provide(layerAccountDeletionTest(fakeDb, calls)));
    },
  );
});
