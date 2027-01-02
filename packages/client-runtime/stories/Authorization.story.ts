import { describe, expect, it } from "@effect/vitest";
import { AuthAccessTokenType } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Base64Url from "effect/encoding/Base64Url";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { BearerConnectionCredential, BearerConnectionProfile } from "../src/connection/catalog.ts";
import { BearerConnectionTarget, RelayConnectionTarget } from "../src/connection/model.ts";
import { ConnectionPersistenceError } from "../src/platform/persistence.ts";
import { fakeClerkToken } from "../testkit/FakePlatform.ts";
import { createAuthEnvironmentAtoms } from "../src/state/auth.ts";
import {
  makeAtomRuntime,
  reconnectHost,
  recordRpcStream,
  type RpcStreamRecorder,
  type StoryStep,
} from "../testkit/story/Runner.ts";
import * as Story from "../testkit/story/Story.ts";

const { Auth } = Story;

describe("Spec: Authorization, DPoP Renewal, and Relay Auth", () => {
  it.effect("enforces address-class authorization timeouts (3s LAN vs 10s tailnet and SSH)", () => {
    const lan = Story.Host.define("env-auth-lan", {
      label: "LAN Auth Box",
      httpBaseUrl: "http://192.168.1.90:3773",
    });
    const tailnet = Story.Host.define("env-auth-tail", {
      label: "Tailnet Auth Box",
      httpBaseUrl: "http://100.101.102.90:3773",
    });
    const sshLoopback = Story.Host.define("env-ssh-loopback", {
      label: "SSH Loopback",
      httpBaseUrl: "http://127.0.0.1:4010",
    });

    return Story.make({
      name: "address-class-auth-timeouts",
      hosts: [lan, tailnet, sshLoopback],
    })(
      Story.Host.setHttpSilent(lan, true),
      Story.Host.setHttpSilent(tailnet, true),
      Story.Host.setHttpSilent(sshLoopback, true),
      Auth.startAttempt(lan, { as: "lan", kind: "bearer", connectionMethod: "direct" }),
      Auth.startAttempt(tailnet, { as: "tailnet", kind: "bearer", connectionMethod: "direct" }),
      Auth.startAttempt(sshLoopback, { as: "ssh", kind: "bearer", connectionMethod: "ssh" }),
      Story.advance("3100 millis"),
      Auth.expectAttempt("lan", {
        failed: { tag: "ConnectionTransientError", reason: "timeout" },
      }),
      Auth.expectAttempt("tailnet", "pending"),
      Auth.expectAttempt("ssh", "pending"),
      Story.advance("7500 millis"),
      Auth.expectAttempt("tailnet", { failed: {} }),
      Auth.expectAttempt("ssh", { failed: {} }),
    );
  });

  it.effect(
    "enforces checked-descriptor cache rules and blocks warm identity impersonation without fetching ws-ticket",
    () => {
      const lan = Story.Host.define("env-auth-lan", {
        label: "LAN Auth Box",
        httpBaseUrl: "http://192.168.1.90:3773",
      });

      return Story.make({ name: "checked-descriptor-cache-and-pinning", hosts: [lan] })(
        // Single-use cache hit (0 fetches), then next authorize re-reads (+1).
        Auth.rememberCounts(lan),
        Auth.rememberCheckedDescriptor(lan, { keepHost: true }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 0 }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 1 }),

        // 6s TTL expiry drops cache (+1).
        Auth.rememberCheckedDescriptor(lan, { keepHost: true }),
        Story.advance("6100 millis"),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 2 }),

        // Plain LAN with keepHost=false refuses cached descriptor and re-reads (+1).
        Auth.rememberCheckedDescriptor(lan, { keepHost: false }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 3 }),

        // Cached mismatch or Option.none() forces a fresh read instead of poisoning/blocking (+2).
        Auth.rememberCheckedDescriptor(lan, { keepHost: true, environmentId: "stale-cached-id" }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 4 }),
        Auth.rememberCheckedDescriptor(lan, { keepHost: true, none: true }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 5 }),

        // Warm identity change blocks with configuration without requesting ws-ticket.
        Auth.setIdentity(lan, "impostor-env"),
        Auth.rememberCounts(lan),
        Auth.authorize(lan, {
          mode: "bearer",
          expectFailure: { tag: "ConnectionBlockedError", reason: "configuration" },
        }),
        Auth.expectCounts(lan, { wsTicketFetchesDelta: 0 }),
        Auth.setIdentity(lan, null),
      );
    },
  );

  it.effect(
    "renews expired direct DPoP tokens, preserves structured 401 failureCause/traceId, and retries session_expired once",
    () => {
      const lan = Story.Host.define("env-auth-lan", {
        label: "LAN Auth Box",
        httpBaseUrl: "http://192.168.1.90:3773",
        dpopEnabled: true,
      });

      return Story.make({ name: "direct-dpop-renewal-and-401s", hosts: [lan] })(
        Auth.seedDirectDpop(lan, { accessToken: "expired-direct-token", expiresInMs: -1_000 }),
        Auth.authorize(lan, {
          mode: "direct-dpop",
          expectHttpAuthTag: "Dpop",
          expectRenewedFrom: "expired-direct-token",
        }),
        Auth.rememberCounts(lan),

        Auth.setHostFault(lan, {
          wsTicket: {
            status: 401,
            dpopFailureReason: "key_mismatch",
            traceId: "trace-dpop_proof_rejected",
            once: true,
          },
        }),
        Auth.authorize(lan, {
          mode: "direct-dpop",
          expectFailure: {
            tag: "ConnectionBlockedError",
            failureCause: "dpop_proof_rejected",
            traceId: "trace-dpop_proof_rejected",
          },
        }),

        Auth.setHostFault(lan, {
          wsTicket: {
            status: 401,
            credentialFailureReason: "session_revoked",
            traceId: "trace-session_revoked",
            once: true,
          },
        }),
        Auth.authorize(lan, {
          mode: "direct-dpop",
          expectFailure: {
            tag: "ConnectionBlockedError",
            failureCause: "session_revoked",
            traceId: "trace-session_revoked",
          },
        }),
        Auth.expectCounts(lan, { tokenExchangesDelta: 0 }),

        Auth.setHostFault(lan, {
          wsTicket: { status: 401, credentialFailureReason: "session_expired", once: true },
        }),
        Auth.authorize(lan, { mode: "direct-dpop" }),
        Auth.expectCounts(lan, { tokenExchangesDelta: 1 }),
      );
    },
  );

  it.effect(
    "preserves live WS across HTTP DPoP refresh and coalesces 6-way renewal despite initiator interruption",
    () => {
      const relayBox = Story.Host.define("env-relay-auth", {
        label: "Cloud Box",
        httpBaseUrl: "https://cloud-box.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-dpop-refresh-and-coalescing",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayBox],
      })(
        Story.Relay.linkHost(relayBox),
        Story.Client.registerRelay(relayBox),
        Story.Client.awaitConnected(relayBox, { minGeneration: 1 }),

        // Live WS stays healthy (gen 1, 0 new sockets) when HTTP DPoP token expires and refreshes.
        Auth.setRelayDpop(relayBox, {
          accessToken: "expired-relay-http-token",
          expiresInMs: -1_000,
        }),
        Auth.rememberCounts(relayBox),
        Auth.fetchSessionState(relayBox, { expectAuthenticated: true }),
        Auth.expectCounts(relayBox, { relayConnectsDelta: 1, socketsDelta: 0 }),
        Story.Client.expectConnected(relayBox, { generation: 1 }),

        // 6-way single-flight coalescing survives initiator interruption and guards stale rejectedAccessToken.
        Auth.setRelayDpop(relayBox, { accessToken: "expired-for-coalesce", expiresInMs: -1_000 }),
        Auth.setRelay(relayBox, { gate: "hold" }),
        Auth.rememberCounts(relayBox),
        Auth.startAttempt(relayBox, { as: "coalesce", kind: "dpop-http", count: 6 }),
        Auth.interruptFirst("coalesce"),
        Auth.setRelay(relayBox, { gate: "release" }),
        Auth.expectAttempt("coalesce", { sharedToken: { count: 5, saveAs: "coalesced" } }),
        Auth.expectCounts(relayBox, { relayConnectsDelta: 1 }),

        Auth.rememberCounts(relayBox),
        Auth.authorize(relayBox, {
          mode: "dpop-http",
          rejectedAccessToken: "expired-for-coalesce",
          expectSameTokenAs: "coalesced",
        }),
        Auth.expectCounts(relayBox, { relayConnectsDelta: 0 }),
      );
    },
  );

  it.effect(
    "blocks mid-flight logout renewal without persistence and preserves manual bearer envs on sign-out",
    () => {
      const relayBox = Story.Host.define("env-relay-auth", {
        label: "Cloud Box",
        httpBaseUrl: "https://cloud-box.example.test",
        dpopEnabled: true,
      });
      const manualBox = Story.Host.define("env-manual-keep", {
        label: "Manual Box",
        httpBaseUrl: "https://manual-box.example.test",
      });

      return Story.make({
        name: "relay-logout-midflight-and-signout-cleanup",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayBox, manualBox],
      })(
        Story.Relay.linkHost(relayBox),
        Story.Client.registerBearer(manualBox),
        Story.Client.registerRelay(relayBox),
        Story.Client.awaitConnected(manualBox, { minGeneration: 1 }),
        Story.Client.awaitConnected(relayBox, { minGeneration: 1 }),

        Auth.setRelayDpop(relayBox, null),
        Auth.setRelay(relayBox, { gate: "hold" }),
        Auth.rememberCounts(relayBox),
        Auth.startAttempt(relayBox, { as: "mid-logout", kind: "dpop-http" }),
        Auth.setCloudState("signed-out"),
        Auth.setRelay(relayBox, { gate: "release" }),
        Auth.expectAttempt("mid-logout", {
          failed: { tag: "ConnectionBlockedError", reason: "authentication" },
        }),
        Auth.expectCounts(relayBox, { hostHttpRequestsDelta: 0 }),
        Auth.expectDpopCache(relayBox, { relayAbsent: true }),

        Story.Relay.signOut(),
        Auth.expectRegistryState({ absent: [relayBox], present: [manualBox] }),
        Story.Client.expectConnected(manualBox),
      );
    },
  );

  it.effect(
    "adopts discovered relay environments, respects removal tombstones, and resets tombstones on sign-out",
    () => {
      const discoveredBox = Story.Host.define("env-discovered", {
        label: "Discovered Box",
        httpBaseUrl: "https://discovered.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-discovery-adoption-and-tombstones",
        hosts: [discoveredBox],
      })(
        Story.advance("10 seconds"),
        Story.Relay.signIn("account-2"),
        Story.Relay.linkHost(discoveredBox, {
          status: "online",
          checkedAt: "2026-06-06T01:00:00.000Z",
        }),
        Story.Relay.refreshDiscovery(),
        Story.Client.awaitConnected(discoveredBox, { minGeneration: 1 }),

        Story.Client.remove(discoveredBox),
        Story.Relay.refreshDiscovery(),
        Story.settle(12),
        Auth.expectRegistryState({ absent: [discoveredBox], removedTombstones: [discoveredBox] }),

        Story.Relay.signOut(),
        Auth.expectRegistryState({ removedTombstonesEmpty: true }),
        Story.Relay.signIn("account-2"),
        Story.Relay.refreshDiscovery(),
        Story.Client.awaitConnected(discoveredBox, { minGeneration: 1 }),
      );
    },
  );

  const saveConnectPairing = (environmentId: EnvironmentId) =>
    Story.do("a direct pairing used a code issued by the previous account", ({ storage }) => {
      const paired = {
        environmentId,
        label: "Away",
        connectionId: "via-connect",
      };
      storage.targetsByEnv.get(environmentId)!.push(new BearerConnectionTarget(paired));
      storage.profiles.set(
        paired.connectionId,
        new BearerConnectionProfile({
          ...paired,
          httpBaseUrl: "https://away.example.test",
          wsBaseUrl: "wss://away.example.test",
          pairedOver: "t3-connect",
        }),
      );
      storage.credentials.set(
        paired.connectionId,
        new BearerConnectionCredential({ token: "old-pairing" }),
      );
    });

  it.effect.each([
    "writable catalog",
    "temporarily read-only catalog",
    "replaced catalog",
    "restart with a replaced catalog",
  ] as const)(
    "waits for the current relay to list a host migrated from another relay (%s)",
    (catalog) => {
      const restart = catalog === "restart with a replaced catalog";
      const replaced = catalog === "replaced catalog" || restart;
      const local = Story.Host.define("here", {
        label: "Here",
        httpBaseUrl: "https://here.example.test",
        dpopEnabled: true,
      });
      const other = Story.Host.define("away", {
        label: "Away",
        httpBaseUrl: "https://away.example.test",
        dpopEnabled: true,
      });
      const late = Story.Host.define("saved-during-cleanup", {
        label: "Late",
        httpBaseUrl: "https://late.example.test",
        dpopEnabled: true,
      });
      return Story.make({ name: "desktop-relay-migration", hosts: [local, other, late] })(
        Story.Client.registerRelay(local),
        Story.Connection.setPrRoutingPermission(local, "read-write"),
        Story.do(
          "load the old desktop catalog before discovery comes online",
          ({ storage, relay }) => {
            relay.listFails = true;
            for (const [box, relayUrl] of [
              [local, "https://RELAY.example.test:443/"],
              [other, "https://other.example.test/"],
            ] as const) {
              storage.targetsByEnv.set(box.environmentId, [
                new RelayConnectionTarget({
                  environmentId: box.environmentId,
                  label: box.environmentId,
                  relayUrl,
                }),
              ]);
            }
            if (!replaced) storage.pinnedEnvs.add(other.environmentId);
            // Older grants identified the machine without naming the relay.
            storage.prRoutingPermissions = [
              ...storage.prRoutingPermissions,
              {
                environmentId: other.environmentId,
                connectionKey: JSON.stringify(["RelayConnectionTarget", other.environmentId]),
                permission: "read-write",
              },
            ];
          },
        ),
        ...(replaced ? [] : [saveConnectPairing(other.environmentId)]),
        ...(catalog === "writable catalog"
          ? [
              Story.do("another window saves an old relay during cleanup", ({ storage }) => {
                storage.beforeRegistrationRemove = () =>
                  Effect.sync(() => {
                    storage.beforeRegistrationRemove = undefined;
                    storage.targetsByEnv.set(late.environmentId, [
                      new RelayConnectionTarget({
                        environmentId: late.environmentId,
                        label: "Late",
                        relayUrl: "https://other.example.test",
                      }),
                    ]);
                  });
              }),
            ]
          : [
              Story.Connection.injectStorageFault(
                replaced
                  ? { hook: "prPermissionWrite", message: "permission store read only" }
                  : { hook: "registrationRemove", message: "catalog read only" },
              ),
            ]),
        Story.Client.restart(),
        Story.Relay.linkHost(local),
        Story.Relay.signIn("account-1"),
        Story.advance("10 seconds"),
        Story.Client.awaitConnected(local, { minGeneration: 1 }),
        Story.do("only the known id reached this relay", (state) => {
          expect(state.relay.connectCalls.map((call) => call.environmentId)).toEqual([
            local.environmentId,
          ]);
        }),
        Auth.expectRegistryState({ absent: [other, late], removedTombstonesEmpty: true }),
        Story.Relay.linkHost(other),
        ...(replaced
          ? [
              Story.do(
                "a second window replaces and pins the machine while revocation is blocked",
                (state) =>
                  Effect.gen(function* () {
                    const { storage } = state;
                    const { environmentId } = other;
                    storage.targetsByEnv.set(environmentId, [
                      new RelayConnectionTarget({ environmentId, label: "Current relay" }),
                    ]);
                    storage.pinnedEnvs.add(environmentId);
                    // Wait for a second refused write before recovery or restart.
                    const retry = yield* Effect.result(
                      Story.Client.registerRelay(other).run(state),
                    );
                    expect(retry).toMatchObject({
                      _tag: "Failure",
                      failure: { cause: expect.any(ConnectionPersistenceError) },
                    });
                    expect(
                      storage.prRoutingPermissions.find((p) => p.environmentId === environmentId)
                        ?.permission,
                    ).toBe("read-write");
                  }),
              ),
              Auth.expectRegistryState({ present: [local], absent: [other] }),
              ...(restart
                ? [
                    Story.Client.restart(),
                    Story.Connection.expectEntry(other, { prRoutingPermission: "off" }),
                  ]
                : []),
              Story.Connection.injectStorageFault({ hook: "prPermissionWrite", clear: true }),
            ]
          : []),
        ...(restart
          ? [Story.Connection.setPrRoutingPermission(other, "read")]
          : [
              Story.do("the current account can list both now", ({ relay }) => {
                relay.listFails = false;
              }),
              Story.Relay.refreshDiscovery(),
              Story.Client.awaitConnected(other, { minGeneration: 1 }),
              Story.do("the old pairing and grant are gone from storage", ({ storage }) => {
                if (!replaced) expect(storage.credentials.has("via-connect")).toBe(false);
                expect(
                  storage.prRoutingPermissions.some((p) => p.environmentId === other.environmentId),
                ).toBe(false);
              }),
            ]),
        // A replacement keeps its own pin. A fresh listing starts unpinned.
        ...(replaced
          ? [Story.Connection.expectEntry(other, { pinned: true })]
          : [Story.Connection.setPinned(other, true)]),
        Story.do("restart before the next listing", (state) => {
          state.relay.listFails = true;
        }),
        Story.Client.restart(),
        Auth.expectRegistryState({ present: [local, other] }),
        Story.Connection.expectEntry(other, {
          pinned: true,
          prRoutingPermission: restart ? "read" : "off",
        }),
        Story.Connection.expectEntry(local, { prRoutingPermission: "read-write" }),
        Story.Client.awaitConnected(other, { minGeneration: 1 }),
        Story.Client.awaitConnected(local, { minGeneration: 1 }),
        Story.Relay.signOut(),
        Auth.expectRegistryState({ absent: [local, other] }),
      );
    },
  );

  it.effect.each([
    "remote",
    "local during another pairing",
    "restart after takeover",
    "restart after grant",
    "restart after pin",
  ] as const)(
    "keeps other machines usable when startup cannot remove a migrated relay (%s)",
    (ownership) => {
      const isLocal = ownership !== "remote";
      const resaved = ownership === "local during another pairing";
      const restart = isLocal && !resaved;
      const grant = resaved || ownership === "restart after grant";
      const pin = resaved || ownership === "restart after pin";
      const alreadyPinned =
        ownership === "restart after takeover" || ownership === "restart after grant";
      const local = Story.Host.define("local-machine", {
        label: "Local",
        httpBaseUrl: "https://local-machine.example.test",
      });
      const other = Story.Host.define("old-relay", {
        label: "Remote",
        httpBaseUrl: "https://remote.example.test",
        dpopEnabled: true,
      });
      const replacePairing = Story.do(
        "a second window pairs on the current relay during cleanup",
        ({ storage }) => {
          storage.beforeRegistrationRemove = (environmentId) =>
            Effect.sync(() => {
              if (environmentId !== other.environmentId) return;
              storage.beforeRegistrationRemove = undefined;
              storage.targetsByEnv.get(environmentId)![0] = new RelayConnectionTarget({
                environmentId,
                label: "Office",
              });
              storage.credentials.set(
                "via-connect",
                new BearerConnectionCredential({ token: "new-pairing" }),
              );
            });
        },
      );
      const expectLocal = Story.Connection.expectEntry(other, {
        targetTag: "PrimaryConnectionTarget",
        ...(pin || alreadyPinned ? { pinned: true } : {}),
        prRoutingPermission: grant ? "read" : "off",
      });
      return Story.make({ name: "desktop-relay-write-fails", hosts: [local, other] })(
        Story.Client.registerBearer(local),
        Story.Client.awaitConnected(local, { minGeneration: 1 }),
        Story.do("load a legacy machine from the old relay", (state) => {
          state.relay.listFails = true;
          if (alreadyPinned) state.storage.pinnedEnvs.add(other.environmentId);
          state.storage.targetsByEnv.set(other.environmentId, [
            new RelayConnectionTarget({
              environmentId: other.environmentId,
              label: "Office",
              relayUrl: "https://old.example.test",
            }),
          ]);
        }),
        saveConnectPairing(other.environmentId),
        Story.Connection.injectStorageFault({
          hook: "registrationRemove",
          times: restart && (pin || grant) ? 2 : 1,
          message: "catalog read only",
        }),
        Story.Client.restart(),
        Story.Relay.signIn("account-1"),
        Story.advance("10 seconds"),
        Story.Client.awaitConnected(local, { minGeneration: 1 }),
        Story.do("no wrong-relay attempt", (state) => {
          expect(state.relay.connectCalls).toEqual([]);
        }),
        ...(isLocal
          ? [
              ...(resaved ? [replacePairing] : []),
              Story.Client.setPlatformPrimary(other),
              Story.settle(2),
              ...(pin ? [Story.Connection.setPinned(other, true)] : []),
              ...(grant ? [Story.Connection.setPrRoutingPermission(other, "read")] : []),
            ]
          : []),
        ...(resaved
          ? [
              Story.Connection.expectStorage(other, {
                bearerCredential: { connectionId: "via-connect", token: "new-pairing" },
              }),
            ]
          : []),
        ...(restart
          ? [Story.Client.restart(), Story.Client.awaitConnected(local, { minGeneration: 1 })]
          : []),
        ...(isLocal ? [expectLocal] : []),
        Story.Relay.signOut(),
        ...(isLocal ? [expectLocal] : []),
        Story.do("drop the old account's routes when the write recovers", (state) => {
          expect(state.storage.ownedDataCleared.includes(other.environmentId)).toBe(!isLocal);
          expect(state.storage.pinnedEnvs.has(other.environmentId)).toBe(pin || alreadyPinned);
          expect(state.storage.targetsByEnv.has(other.environmentId)).toBe(false);
          expect(state.storage.credentials.has("via-connect")).toBe(false);
        }),
        Story.Client.expectConnected(local),
      );
    },
  );

  it.effect.each([
    "sign-out",
    "manual registration",
    "cross-window sign-out",
    "new address",
  ] as const)("recovers a separate pairing after a failed relay migration (%s)", (action) => {
    const box = Story.Host.define("also-paired", {
      label: "Also paired",
      httpBaseUrl: "https://paired.example.test",
      dpopEnabled: true,
    });
    const { environmentId } = box;
    const otherAddress = Story.Host.define("other-address", {
      label: "Other address",
      httpBaseUrl: "https://other-address.example.test",
    });
    const oldRelay = new RelayConnectionTarget({
      environmentId,
      label: "Office",
      relayUrl: "https://other.example.test",
    });
    return Story.make({ name: "relay-migration-pairing", hosts: [box, otherAddress] })(
      Story.Client.registerBearer(box),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Story.Connection.setPinned(box, true),
      Story.do("open a mixed catalog before discovery", ({ storage, relay }) => {
        relay.listFails = true;
        storage.targetsByEnv.get(environmentId)!.unshift(oldRelay);
      }),
      Story.Connection.injectStorageFault({
        hook: "registrationRemove",
        message: "catalog read only",
      }),
      Story.Client.restart(),
      Story.Relay.signIn("account-1"),
      Auth.expectRegistryState({ absent: [box] }),
      ...(action === "new address"
        ? [
            Auth.setIdentity(otherAddress, environmentId),
            Story.Onboarding.expectPairBlocked(otherAddress, {
              pairingCode: "unused-code",
              reason: "configuration",
              expectZeroTokenExchanges: true,
            }),
          ]
        : []),
      ...(action === "manual registration"
        ? [
            Story.Relay.linkHost(box),
            Story.Client.registerRelay(box),
            Story.Connection.expectEntry(box, { alternateRouteCount: 1 }),
          ]
        : []),
      ...(action === "cross-window sign-out"
        ? [
            Story.Client.registerRelay(box),
            saveConnectPairing(environmentId),
            Story.do("queue a pairing during unlisting, then sign out", (state) =>
              Effect.gen(function* () {
                const registry = state.registry();
                const { storage } = state;
                const current = storage.targetsByEnv.get(environmentId)!;
                const removing = yield* Deferred.make<void>();
                const release = yield* Deferred.make<void>();
                storage.beforeRegistrationRemove = () =>
                  Deferred.succeed(removing, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                  );
                const dropping = yield* registry
                  .dropUnlisted(new Set(), { adopt: yield* registry.relayGeneration })
                  .pipe(Effect.forkChild({ startImmediately: true }));
                yield* Deferred.await(removing);
                const registration = yield* Story.Client.registerBearer(box)
                  .run(state)
                  .pipe(Effect.forkChild({ startImmediately: true }));
                // Another window saves the old relay during unlisting, then restores
                // the current one as the migration write fails.
                storage.targetsByEnv.set(environmentId, [oldRelay]);
                const reading = yield* Deferred.make<void>();
                const resume = yield* Deferred.make<void>();
                storage.beforeRegistrationRemove = () => {
                  storage.beforeRegistrationRemove = undefined;
                  storage.targetsByEnv.set(environmentId, current);
                  storage.beforeProfileGet = () =>
                    Deferred.succeed(reading, undefined).pipe(
                      Effect.andThen(Deferred.await(resume)),
                    );
                  return Effect.fail(
                    new ConnectionPersistenceError({
                      operation: "remove-connection",
                      message: "catalog read only",
                    }),
                  );
                };
                yield* Deferred.succeed(release, undefined);
                yield* Fiber.join(dropping);
                yield* Deferred.await(reading);
                storage.beforeProfileGet = undefined;
                const signOut = yield* Story.Relay.signOut()
                  .run(state)
                  .pipe(Effect.forkChild({ startImmediately: true }));
                yield* Deferred.succeed(resume, undefined);
                yield* Fiber.join(signOut);
                yield* Fiber.join(registration);
                expect(storage.credentials.has("via-connect")).toBe(false);
                expect(storage.targetsByEnv.get(environmentId)?.map((t) => t._tag)).toEqual([
                  "BearerConnectionTarget",
                ]);
              }),
            ),
          ]
        : [Story.Relay.signOut()]),
      Story.Connection.expectEntry(box, {
        targetTag: "BearerConnectionTarget",
        pinned: true,
        alternateRouteCount: 0,
      }),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Story.Client.restart(),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
    );
  });

  it.effect(
    "drops the T3 Connect routes of a machine the account no longer lists, and no data",
    () => {
      const connectOnly = Story.Host.define("env-connect-only", {
        label: "Connect Only",
        httpBaseUrl: "https://connect-only.example.test",
        dpopEnabled: true,
      });
      const paired = Story.Host.define("env-also-paired", {
        label: "Also Paired",
        httpBaseUrl: "https://paired.example.test",
        dpopEnabled: true,
      });
      const both = [connectOnly, paired];
      const relist = [Story.Relay.refreshDiscovery(), Story.settle(12)];
      const routes = (expected: ReadonlyArray<ReadonlyArray<string>>) =>
        Story.do(`saved routes ${JSON.stringify(expected)}`, (state) => {
          expect(
            both.map(({ environmentId }) =>
              (state.storage.targetsByEnv.get(environmentId) ?? []).map((target) => target._tag),
            ),
          ).toEqual(expected);
        });
      const kept = [["RelayConnectionTarget"], ["BearerConnectionTarget", "RelayConnectionTarget"]];
      const cachedRow = `${connectOnly.environmentId}::usage`;

      return Story.make({ name: "relay-discovery-drops-unlisted", hosts: both })(
        Story.advance("10 seconds"),
        Story.Relay.signIn("account-1"),
        ...both.map((box) => Story.Relay.linkHost(box)),
        Story.Relay.refreshDiscovery(),
        ...both.map((box) => Story.Client.awaitConnected(box, { minGeneration: 1 })),
        Story.Client.registerBearer(paired),
        Story.Client.setEnabled(connectOnly, false),
        routes(kept),

        // Neither a failed listing nor another account's removes anything.
        Story.do("the account removes both, and its list does not load", (state) => {
          for (const box of both) state.relay.unlinkHost(box.environmentId);
          state.relay.listFails = true;
          state.storage.queryCache.set(cachedRow, "cached");
        }),
        ...relist,
        routes(kept),
        Story.do("the list loads again", (state) => {
          state.relay.listFails = false;
        }),
        Story.Relay.signIn("account-1", fakeClerkToken("account-2")),
        ...relist,
        routes(kept),

        Story.Relay.signIn("account-1"),
        ...relist,
        routes([[], ["BearerConnectionTarget"]]),
        Auth.expectRegistryState({
          absent: [connectOnly],
          present: [paired],
          removedTombstonesEmpty: true,
        }),
        Story.do("cached data stays", (state) => {
          expect(state.storage.ownedDataCleared).toEqual([]);
          expect(state.storage.queryCache.has(cachedRow)).toBe(true);
        }),

        // Linked again, it comes back as a new machine, switched on after a restart too.
        Story.Relay.linkHost(connectOnly),
        ...relist,
        routes([["RelayConnectionTarget"], ["BearerConnectionTarget"]]),
        Story.do("switched on", (state) => {
          expect(state.storage.disabledEnvs.size).toBe(0);
        }),

        // Data kept for a dropped machine goes with the account, like that of a listed one.
        Story.do("the account removes it while another window restores the old relay", (state) => {
          const { environmentId } = connectOnly;
          state.relay.unlinkHost(environmentId);
          state.storage.targetsByEnv.set(environmentId, [
            new RelayConnectionTarget({
              environmentId,
              label: "Connect Only",
              relayUrl: "https://other.example.test",
            }),
          ]);
        }),
        saveConnectPairing(connectOnly.environmentId),
        ...relist,
        Auth.expectRegistryState({ absent: [connectOnly], present: [paired] }),
        Story.do("the previous account's pairing is gone before restart", ({ storage }) => {
          expect(storage.credentials.has("via-connect")).toBe(false);
        }),
        Story.Client.restart(),
        Story.Relay.signOut(),
        Story.do("cached data is gone", (state) => {
          expect(state.storage.ownedDataCleared).toEqual([connectOnly.environmentId]);
          expect(state.storage.queryCache.has(cachedRow)).toBe(false);
        }),
        Auth.expectRegistryState({ present: [paired], removedTombstonesEmpty: true }),

        // Another tab saved it first, with a direct pairing. This one uses it as it is.
        Story.advance("10 seconds"),
        Story.Relay.signIn("account-1"),
        Story.do("another tab saves it", (state) => {
          const { environmentId } = connectOnly;
          state.storage.targetsByEnv.set(environmentId, [
            new BearerConnectionTarget({ environmentId, label: "Paired", connectionId: "tab-2" }),
            new RelayConnectionTarget({ environmentId, label: "Paired" }),
          ]);
        }),
        Story.Relay.linkHost(connectOnly),
        ...relist,
        routes([["BearerConnectionTarget", "RelayConnectionTarget"], ["BearerConnectionTarget"]]),
        Auth.expectRegistryState({ present: [connectOnly, paired] }),
        Story.Relay.signOut(),
        routes([["BearerConnectionTarget"], ["BearerConnectionTarget"]]),
      );
    },
  );

  const lanEndpoint = {
    httpBaseUrl: "http://192.168.1.77:3773",
    wsBaseUrl: "ws://192.168.1.77:3773",
  };
  const rotatedRelay = "https://deep-relay-v2.example.test";
  const lanBox = Story.Host.define("env-dpop-lan", {
    label: "LAN DPoP Box",
    httpBaseUrl: "https://deep-relay.example.test",
    aliasOrigins: [lanEndpoint.httpBaseUrl, rotatedRelay],
    dpopEnabled: true,
    capabilities: { repositoryIdentity: true, connectSessionRenewal: true },
  });
  const learnedLan = (name: string, connection?: { readonly directWebSocketHeaders: "dpop" }) =>
    Story.make({
      name,
      ...(connection === undefined ? {} : { connection }),
      initialCloudAccount: { accountId: "account-1" },
      hosts: [lanBox],
    });
  const connectRelay = () => [
    Story.Relay.linkHost(lanBox),
    Story.Client.registerRelay(lanBox),
    Story.Client.awaitConnected(lanBox, { minGeneration: 1 }),
  ];
  const uncachedRelay = () => [...connectRelay(), Auth.setRelayDpop(lanBox, null)];
  const expectLanMint = (...steps: Array<StoryStep>) => {
    let previousToken: string | undefined;
    let requestStart: number;
    let proofStart: number;
    let bootstrapStart: number;
    return [
      Story.do("mark the start of the LAN mint", (state) => {
        previousToken = state.storage.dpopTokens.get(lanBox.environmentId)?.accessToken;
        requestStart = state.host(lanBox).httpRequests.length;
        proofStart = state.dpopSigner.proofs.length;
        bootstrapStart = state.relay.bootstrapCredentials.length;
      }),
      ...steps,
      Story.do("verify the LAN mint and saved relay endpoint", (state) => {
        const url = `${lanEndpoint.httpBaseUrl}/oauth/token`;
        const requests = state.host(lanBox).httpRequests.slice(requestStart);
        const proofs = state.dpopSigner.proofs
          .slice(proofStart)
          .filter((p) => p.url.endsWith("/oauth/token"));
        const credentials = state.relay.bootstrapCredentials.slice(bootstrapStart);
        expect(credentials).toHaveLength(1);
        expect(proofs).toMatchObject([{ method: "POST", url }]);
        const exchange = requests.findIndex((r) => r.pathname === "/oauth/token");
        expect(requests[exchange]).toMatchObject({
          method: "POST",
          url,
          headers: { dpop: proofs[0]!.proof },
        });
        expect(new URLSearchParams(requests[exchange]!.body ?? "").get("subject_token")).toBe(
          credentials[0],
        );
        expect(requests[exchange - 1]).toMatchObject({
          method: "GET",
          url: `${lanEndpoint.httpBaseUrl}/.well-known/t3/environment`,
          cache: "no-store",
        });
        const cached = state.storage.dpopTokens.get(lanBox.environmentId);
        expect(cached?.endpoint.httpBaseUrl).toBe(lanBox.options.httpBaseUrl);
        expect(cached?.accessToken).not.toBe(previousToken);
      }),
    ];
  };

  it.effect(
    "reuses cached relay DPoP over learned LAN and refuses token leak on impersonated LAN origin",
    () => {
      const box = lanBox;
      return learnedLan("learned-lan-dpop-reuse-and-pinning")(
        ...connectRelay(),

        Auth.rememberCounts(box),
        Auth.authorize(box, {
          mode: "dpop",
          directEndpoint: lanEndpoint,
          expectHttpBaseUrl: lanEndpoint.httpBaseUrl,
        }),
        Auth.expectCounts(box, { relayConnectsDelta: 0 }),

        Auth.saveRelayToken(box, "before-impostor"),
        Auth.setIdentity(box, "someone-else", { origin: lanEndpoint.httpBaseUrl }),
        Auth.rememberCounts(box, { origin: lanEndpoint.httpBaseUrl }),
        Auth.authorize(box, { mode: "dpop", directEndpoint: lanEndpoint, expectFailure: {} }),
        Auth.expectCounts(box, { wsTicketFetchesDelta: 0, origin: lanEndpoint.httpBaseUrl }),
        Auth.expectDpopCache(box, { relaySameAs: "before-impostor" }),
        Auth.setIdentity(box, null, { origin: lanEndpoint.httpBaseUrl }),

        // Without internet the tunnel never delivers the token, so the LAN still takes it.
        Auth.setRelay(box, { connectFault: { kind: "unavailable" } }),
        Story.Connection.setEndpoint(box, { httpNetworkError: true }),
        Auth.authorize(box, { mode: "dpop", expectFailure: {} }),
        Auth.authorize(box, {
          mode: "dpop",
          directEndpoint: lanEndpoint,
          expectHttpBaseUrl: lanEndpoint.httpBaseUrl,
        }),
        Story.Connection.setEndpoint(box, { httpNetworkError: false }),

        // One the host refused over the tunnel is not used again, over the LAN either.
        Auth.setRelay(box, { connectFault: null }),
        Auth.authorize(box, { mode: "dpop" }),
        Auth.setRelay(box, { connectFault: { kind: "unavailable" } }),
        Auth.setHostFault(box, {
          wsTicket: { status: 401, credentialFailureReason: "session_expired", once: true },
          tokenExchange: { networkError: true },
        }),
        Auth.rememberCounts(box, { origin: lanEndpoint.httpBaseUrl }),
        Auth.authorize(box, { mode: "dpop", expectFailure: {} }),
        Auth.authorize(box, { mode: "dpop", directEndpoint: lanEndpoint, expectFailure: {} }),
        Auth.expectCounts(box, { wsTicketFetchesDelta: 0, origin: lanEndpoint.httpBaseUrl }),
      );
    },
  );

  it.effect("mints a learned LAN connection token at the LAN address after cloud bootstrap", () =>
    learnedLan("learned-lan-mint")(
      ...uncachedRelay(),
      Auth.rememberCounts(lanBox),
      ...expectLanMint(Auth.authorize(lanBox, { mode: "dpop", directEndpoint: lanEndpoint })),
      Auth.expectCounts(lanBox, {
        relayConnectsDelta: 1,
        descriptorFetchesDelta: 2,
        tokenExchangesDelta: 1,
      }),
      Auth.setHostFault(lanBox, {
        wsTicket: { status: 401, credentialFailureReason: "session_expired", once: true },
      }),
      ...expectLanMint(Auth.authorize(lanBox, { mode: "dpop", directEndpoint: lanEndpoint })),
      Auth.expectCounts(lanBox, { relayConnectsDelta: 2, tokenExchangesDelta: 2 }),
    ),
  );

  it.effect("mints at the LAN address when the socket carries the token in headers", () =>
    learnedLan("learned-lan-header-mint", { directWebSocketHeaders: "dpop" })(
      ...uncachedRelay(),
      Auth.rememberCounts(lanBox),
      ...expectLanMint(Auth.authorize(lanBox, { mode: "dpop", directEndpoint: lanEndpoint })),
      Auth.expectCounts(lanBox, { tokenExchangesDelta: 1, wsTicketFetchesDelta: 0 }),
    ),
  );

  it.effect("withholds the bootstrap credential when the LAN host changes during bootstrap", () =>
    learnedLan("learned-lan-changed-host")(
      Story.Relay.linkHost(lanBox),
      Auth.setRelay(lanBox, { gate: "hold" }),
      Auth.rememberCounts(lanBox),
      Auth.startAttempt(lanBox, { as: "lan", kind: "dpop", directEndpoint: lanEndpoint }),
      Story.settle(),
      Auth.expectCounts(lanBox, { relayConnectsDelta: 1, descriptorFetchesDelta: 1 }),
      Auth.setIdentity(lanBox, "someone-else", { origin: lanEndpoint.httpBaseUrl }),
      Auth.setRelay(lanBox, { gate: "release" }),
      Auth.expectAttempt("lan", { failed: { reason: "configuration" } }),
      Auth.expectCounts(lanBox, { tokenExchangesDelta: 0, wsTicketFetchesDelta: 0 }),
      Story.do("no token proof for a mismatched host", (state) => {
        expect(state.dpopSigner.proofs.some((proof) => proof.url.endsWith("/oauth/token"))).toBe(
          false,
        );
      }),
    ),
  );

  it.effect("keeps the rotated relay endpoint when an older LAN mint finishes last", () =>
    learnedLan("learned-lan-relay-rotation")(
      ...uncachedRelay(),
      Story.HttpAuth.setTokenExchange(lanBox, { stall: true }),
      Auth.startAttempt(lanBox, { as: "lan", kind: "dpop", directEndpoint: lanEndpoint }),
      Story.HttpAuth.awaitRequest(lanBox, "token"),
      Auth.setHostFault(lanBox, { tokenExchange: null }),
      Story.Relay.linkHost(lanBox, { httpBaseUrl: rotatedRelay }),
      Auth.authorize(lanBox, { mode: "dpop-http", saveTokenAs: "rotated" }),
      Auth.expectAttempt("lan", "pending"),
      Story.HttpAuth.setTokenExchange(lanBox, null),
      Auth.expectAttempt("lan", { sharedToken: { count: 1 } }),
      Auth.expectDpopCache(lanBox, { relaySameAs: "rotated" }),
      Story.HttpAuth.respond(lanBox, "session", { kind: "ok" }),
      Story.HttpAuth.fetch(lanBox, "session"),
      Story.HttpAuth.expectSuccess(Story.HttpAuth.SESSION),
      Story.HttpAuth.expectLastCall({
        urls: [`${rotatedRelay}/api/auth/session`],
        relayConnects: 0,
      }),
    ),
  );

  const connectLan = () => [
    ...connectRelay(),
    Auth.setRelayDpop(lanBox, { expiresInMs: 120_000 }),
    Story.Connection.pushDiscovery(lanBox, {
      directEndpoints: [{ httpBaseUrl: lanEndpoint.httpBaseUrl, kind: "lan" }],
    }),
    Story.Client.awaitConnected(lanBox, { minGeneration: 2 }),
    Story.Connection.expectState(lanBox, {
      prepared: { httpBaseUrlContains: lanEndpoint.httpBaseUrl },
    }),
    Auth.rememberCounts(lanBox),
  ];

  it.effect("renews a rejected HTTP token at the learned LAN address", () =>
    learnedLan("learned-lan-http")(
      ...connectLan(),
      Story.HttpAuth.respond(lanBox, "session", { kind: "unauthenticated-once-then-ok" }),
      ...expectLanMint(Story.HttpAuth.fetch(lanBox, "session", { auth: "current-prepared" })),
      Story.HttpAuth.expectSuccess(Story.HttpAuth.SESSION),
      Story.HttpAuth.expectLastCall({
        urls: [
          `${lanEndpoint.httpBaseUrl}/api/auth/session`,
          `${lanEndpoint.httpBaseUrl}/api/auth/session`,
        ],
        relayConnects: 1,
        freshDpopTokenOnRetry: true,
      }),
    ),
  );

  it.effect("renews a live socket at the learned LAN address before expiry", () =>
    learnedLan("learned-lan-live-renewal")(
      ...connectLan(),
      ...expectLanMint(Story.advance("60 seconds")),
      Auth.expectCounts(lanBox, { relayConnectsDelta: 1, tokenExchangesDelta: 1, socketsDelta: 0 }),
    ),
  );

  const expectHostRenewals = (label: string, urls: ReadonlyArray<string>) => {
    let start = 0;
    let approved: string | undefined;
    return {
      mark: Story.do(`${label}: remember the approved token`, (state) => {
        start = state.host(lanBox).httpRequests.length;
        approved = state.storage.dpopTokens.get(lanBox.environmentId)?.accessToken;
      }),
      verify: Story.do(`${label}: verify the renewal requests`, (state) => {
        const exchanges = state
          .host(lanBox)
          .httpRequests.slice(start)
          .filter((request) => request.pathname === "/oauth/token");
        expect(exchanges.map((request) => request.url)).toEqual(urls);
        for (const request of exchanges) {
          const form = new URLSearchParams(request.body ?? "");
          expect(form.get("subject_token")).toBe(approved);
          expect(form.get("subject_token_type")).toBe(AuthAccessTokenType);
          expect(form.get("account_token")).toBe("live-sign-in-1");
        }
      }),
    };
  };
  // Never the plain HTTP address, where others on the network could read the sign-in proof.
  const tunnelTokenUrl = `${lanBox.options.httpBaseUrl}/oauth/token`;

  it.effect.each([
    { outage: "does not answer", connectFault: { kind: "silent" } },
    { outage: "is unreachable", connectFault: { kind: "network_error" } },
    { outage: "answers 504", connectFault: { kind: "unavailable", status: 504 } },
  ] as const)("renews at the host while the relay $outage", ({ connectFault }) => {
    const live = expectHostRenewals("live socket", [tunnelTokenUrl]);
    const reconnect = expectHostRenewals("reconnect", [tunnelTokenUrl]);
    const tunnel = expectHostRenewals("tunnel", [tunnelTokenUrl]);
    return learnedLan(`learned-lan-outage-${connectFault.kind}`)(
      ...connectLan(),
      Story.do("the host learned which sign-in this session comes from", (state) => {
        const [login] = state
          .host(lanBox)
          .httpRequests.filter((request) => request.pathname === "/oauth/token");
        expect(new URLSearchParams(login?.body ?? "").get("account_session")).toBe("sign-in-1");
      }),
      Auth.setRelay(lanBox, { connectFault }),
      live.mark,
      Story.advance("75 seconds"),
      live.verify,
      Auth.expectCounts(lanBox, { tokenExchangesDelta: 1, socketsDelta: 0 }),

      // A device that was away past its token's hour.
      Auth.setRelayDpop(lanBox, { expiresInMs: -1_000 }),
      reconnect.mark,
      Auth.startAttempt(lanBox, { as: "away", kind: "dpop", directEndpoint: lanEndpoint }),
      Story.settle(),
      Story.advance("12 seconds"),
      Auth.expectAttempt("away", { sharedToken: { count: 1 } }),
      reconnect.verify,

      // The tunnel does not run through the relay, so it keeps working too. A ticket it fails to
      // hand out must not cost the device the token it renews with.
      Auth.setHostFault(lanBox, { wsTicket: { status: 503, once: true } }),
      tunnel.mark,
      Auth.startAttempt(lanBox, { as: "tunnel", kind: "dpop" }),
      Story.settle(),
      Story.advance("12 seconds"),
      Auth.expectAttempt("tunnel", { sharedToken: { count: 1 } }),
      tunnel.verify,
    );
  });

  const readableAccount = {
    accountId: "account-1",
    clerkToken: ['{"alg":"RS256"}', '{"sub":"account-1"}', "signature"]
      .map((part) => Base64Url.encode(part))
      .join("."),
  };

  it.effect("renews at every host while they all queue for one hung relay request", () => {
    const boxes = [1, 2, 3, 4].map((index) =>
      Story.Host.define(`env-outage-${index}`, {
        label: `Box ${index}`,
        httpBaseUrl: `https://outage-${index}.example.test`,
        dpopEnabled: true,
        capabilities: { repositoryIdentity: true, connectSessionRenewal: true },
      }),
    );
    return Story.make({
      name: "relay-outage-many-hosts",
      // Hosts share one relay token, and queue for it, only when the account is readable.
      initialCloudAccount: readableAccount,
      hosts: boxes,
    })(
      ...boxes.flatMap((box) => [
        Story.Relay.linkHost(box),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Auth.rememberCounts(box),
      ]),
      Story.do("hang the relay's token exchange", (state) => {
        state.relay.tokenExchangeDelay = "1 hour";
      }),
      // The relay's own token lasts 30 minutes, a host's an hour, renewed from a minute before.
      // One hung request at a time takes 10 s, so waiting in line would take the last host 40 s.
      Story.advance("3565 seconds"),
      ...boxes.map((box) => Auth.expectCounts(box, { tokenExchangesDelta: 1, socketsDelta: 0 })),
    );
  });

  it.effect.each([
    {
      answer: "has no tunnel for the host",
      connectFault: { kind: "tunnel_not_enabled" },
      forgets: false,
    },
    { answer: "no longer has the link", connectFault: null, forgets: true },
    {
      answer: "refuses for a reason only newer clients know",
      connectFault: { kind: "unavailable", status: 403 },
      forgets: true,
    },
    {
      answer: "limits requests",
      connectFault: { kind: "unavailable", status: 429 },
      forgets: false,
    },
  ] as const)(
    "never renews at the host when the relay $answer",
    ({ answer, connectFault, forgets }) =>
      learnedLan(`learned-lan-refused-${answer}`)(
        ...connectRelay(),
        connectFault === null
          ? Story.do("unlink the host at the relay", (state) =>
              state.relay.unlinkHost(lanBox.environmentId),
            )
          : Auth.setRelay(lanBox, { connectFault }),
        Auth.setRelayDpop(lanBox, { expiresInMs: -1_000 }),
        Auth.rememberCounts(lanBox),
        Auth.authorize(lanBox, { mode: "dpop", directEndpoint: lanEndpoint, expectFailure: {} }),
        Auth.authorize(lanBox, { mode: "dpop", expectFailure: {} }),
        ...(forgets
          ? [
              // An outage right after the refusal does not bring the approval back.
              Story.Relay.linkHost(lanBox),
              Auth.setRelay(lanBox, { connectFault: { kind: "unavailable", status: 503 } }),
              Auth.authorize(lanBox, {
                mode: "dpop",
                directEndpoint: lanEndpoint,
                expectFailure: {},
              }),
            ]
          : []),
        Auth.expectCounts(lanBox, { tokenExchangesDelta: 0 }),
      ),
  );

  it.effect("a refusal on one route stops a renewal another route has under way", () => {
    const refuse = [
      Story.do("unlink the host at the relay", (state) =>
        state.relay.unlinkHost(lanBox.environmentId),
      ),
      Auth.authorize(lanBox, { mode: "dpop", directEndpoint: lanEndpoint, expectFailure: {} }),
    ];
    const startTunnel = (as: string) => [
      Auth.setRelay(lanBox, { connectFault: { kind: "silent" } }),
      Auth.setRelayDpop(lanBox, { expiresInMs: -1_000 }),
      Auth.rememberCounts(lanBox),
      Auth.startAttempt(lanBox, { as, kind: "dpop" }),
      Story.settle(),
    ];
    return learnedLan("refusal-beats-concurrent-renewal")(
      ...connectRelay(),
      // The tunnel route already asked the host, whose answer comes after the refusal and is void.
      Story.HttpAuth.setTokenExchange(lanBox, { stall: true }),
      ...startTunnel("asked"),
      Story.advance("16 seconds"),
      Story.HttpAuth.awaitRequest(lanBox, "token"),
      ...refuse,
      Story.HttpAuth.setTokenExchange(lanBox, null),
      Auth.expectAttempt("asked", { failed: { tag: "ConnectionTransientError" } }),
      Auth.expectDpopCache(lanBox, { relayAbsent: true }),

      // The tunnel route already has the host's answer when the other route's refusal arrives.
      Story.Relay.linkHost(lanBox),
      Auth.setRelay(lanBox, { connectFault: null }),
      Auth.authorize(lanBox, { mode: "dpop" }),
      Auth.setRelayDpop(lanBox, { expiresInMs: -1_000 }),
      Auth.setRelay(lanBox, { connectFault: { kind: "delay", delay: "2 seconds" } }),
      Auth.startAttempt(lanBox, { as: "refused", kind: "dpop", directEndpoint: lanEndpoint }),
      Story.settle(),
      Auth.setRelay(lanBox, { connectFault: { kind: "unavailable", status: 503 } }),
      Auth.authorize(lanBox, { mode: "dpop" }),
      Story.do("unlink the host at the relay", (state) =>
        state.relay.unlinkHost(lanBox.environmentId),
      ),
      Story.advance("3 seconds"),
      Auth.expectAttempt("refused", { failed: {} }),
      Auth.expectDpopCache(lanBox, { relayAbsent: true }),

      // The tunnel route is still waiting for the relay when the refusal arrives.
      Story.Relay.linkHost(lanBox),
      Auth.authorize(lanBox, { mode: "dpop" }),
      ...startTunnel("waiting"),
      ...refuse,
      Story.advance("11 seconds"),
      Auth.expectAttempt("waiting", { failed: { tag: "ConnectionTransientError" } }),
      Auth.expectCounts(lanBox, { tokenExchangesDelta: 0 }),
    );
  });

  it.effect("does not renew at the host once the account was signed out elsewhere", () =>
    learnedLan("signed-out-elsewhere-in-an-outage")(
      ...connectRelay(),
      Auth.setRelay(lanBox, { connectFault: { kind: "unavailable", status: 503 } }),
      Auth.setRelayDpop(lanBox, { expiresInMs: -1_000 }),
      Story.do("sign out elsewhere", (state) => state.platform.signOutElsewhere()),
      Auth.rememberCounts(lanBox),
      Auth.authorize(lanBox, {
        mode: "dpop",
        directEndpoint: lanEndpoint,
        expectFailure: { tag: "ConnectionTransientError" },
      }),
      Auth.expectCounts(lanBox, { tokenExchangesDelta: 0 }),
    ),
  );

  it.effect("waits out the outage when the host cannot renew, and never asks an older host", () =>
    learnedLan("learned-lan-outage-no-renewal")(
      ...connectRelay(),
      Auth.setRelay(lanBox, { connectFault: { kind: "unavailable", status: 503 } }),
      Auth.setRelayDpop(lanBox, { expiresInMs: -1_000 }),
      Auth.setHostFault(lanBox, { tokenExchange: { status: 401 } }),
      Auth.authorize(lanBox, {
        mode: "dpop",
        directEndpoint: lanEndpoint,
        expectFailure: { tag: "ConnectionTransientError" },
      }),
      Story.Host.configure(lanBox, "lose the renewal capability", (host) => {
        const { connectSessionRenewal: _, ...capabilities } = host.descriptor.capabilities;
        host.descriptor = { ...host.descriptor, capabilities };
      }),
      Auth.rememberCounts(lanBox),
      Auth.authorize(lanBox, {
        mode: "dpop",
        directEndpoint: lanEndpoint,
        expectFailure: { tag: "ConnectionTransientError" },
      }),
      Auth.expectCounts(lanBox, { tokenExchangesDelta: 0 }),
      Auth.setHostFault(lanBox, { tokenExchange: null }),
      Auth.setRelay(lanBox, { connectFault: null }),
      Auth.authorize(lanBox, { mode: "dpop", directEndpoint: lanEndpoint }),
    ),
  );

  it.effect("does not ask the host again while it is slow to redeem the relay's approval", () =>
    learnedLan("slow-host-healthy-relay")(
      ...connectRelay(),
      Auth.setRelayDpop(lanBox, { expiresInMs: -1_000 }),
      Auth.setRelay(lanBox, { connectFault: { kind: "delay", delay: "8 seconds" } }),
      Story.HttpAuth.setTokenExchange(lanBox, { stall: true }),
      Auth.rememberCounts(lanBox),
      Auth.startAttempt(lanBox, { as: "slow host", kind: "dpop" }),
      Story.settle(),
      Story.advance("8 seconds"),
      Story.HttpAuth.awaitRequest(lanBox, "token"),
      // Past the 15 seconds the relay gets to answer.
      Story.advance("8 seconds"),
      Auth.expectCounts(lanBox, { tokenExchangesDelta: 1 }),
      Story.HttpAuth.setTokenExchange(lanBox, null),
      Auth.expectAttempt("slow host", { sharedToken: { count: 1 } }),
    ),
  );

  it.effect("keeps the relay's late answer when the host can't renew", () => {
    const [stuck, older] = ["stuck", "older"].map((name) =>
      Story.Host.define(`env-late-${name}`, {
        label: name,
        httpBaseUrl: `https://late-${name}.example.test`,
        dpopEnabled: true,
      }),
    ) as [ReturnType<typeof Story.Host.define>, ReturnType<typeof Story.Host.define>];
    const setTokenDelay = (delay: Duration.Input) =>
      Story.do(`the relay's token exchange takes ${String(delay)}`, (state) => {
        state.relay.tokenExchangeDelay = delay;
      });
    return Story.make({
      name: "slow-relay-older-host",
      initialCloudAccount: readableAccount,
      hosts: [stuck, older],
    })(
      ...[stuck, older].flatMap((box) => [
        Story.Relay.linkHost(box),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
      ]),
      // Past the relay's own token, which hosts share and queue for.
      Story.advance("31 minutes"),
      Auth.setRelayDpop(stuck, { expiresInMs: -1_000 }),
      Auth.setRelayDpop(older, { expiresInMs: -1_000 }),
      Auth.rememberCounts(older),
      setTokenDelay("1 hour"),
      Auth.startAttempt(stuck, { as: "stuck", kind: "dpop" }),
      Story.settle(),
      setTokenDelay("7 seconds"),
      Auth.startAttempt(older, { as: "slow", kind: "dpop" }),
      Story.settle(),
      // Ten seconds behind the stuck request and seven for its own. The host is asked at fifteen.
      Story.advance("16 seconds"),
      Auth.expectCounts(older, { tokenExchangesDelta: 0 }),
      Story.advance("2 seconds"),
      Auth.expectAttempt("slow", { sharedToken: { count: 1 } }),
      Auth.expectAttempt("stuck", { failed: {} }),
    );
  });

  it.effect(
    "recovers from cached relay 401 eviction and 503 rotated tunnel refresh, and blocks wrong-envId relay connect",
    () => {
      const box = Story.Host.define("env-dpop-relay-recovery", {
        label: "Relay Recovery Box",
        httpBaseUrl: "https://deep-relay.example.test",
        aliasOrigins: ["https://deep-relay-v2.example.test"],
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-dpop-401-503-and-envid-guard",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        // 401 session_expired evicts cached relay token and re-connects once.
        Auth.rememberCounts(box),
        Auth.setHostFault(box, {
          wsTicket: { status: 401, credentialFailureReason: "session_expired", once: true },
        }),
        Auth.authorize(box, { mode: "dpop" }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),

        // 503 triggers rotated tunnel refresh via relay /connect.
        Auth.rememberCounts(box),
        Auth.setHostFault(box, { wsTicket: { status: 503, once: true } }),
        Auth.setRelay(box, {
          endpoint: {
            httpBaseUrl: "https://deep-relay-v2.example.test",
            wsBaseUrl: "wss://deep-relay-v2.example.test",
          },
        }),
        Auth.authorize(box, {
          mode: "dpop",
          expectHttpBaseUrl: "https://deep-relay-v2.example.test",
        }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),

        // A tunnel that hangs is given up on even if another tab saved a newer token for it since.
        Auth.rememberCounts(box),
        Story.Connection.setEndpoint(box, {
          origin: "https://deep-relay-v2.example.test",
          httpSilent: true,
        }),
        Auth.setRelay(box, {
          endpoint: {
            httpBaseUrl: "https://deep-relay.example.test",
            wsBaseUrl: "wss://deep-relay.example.test",
          },
        }),
        Auth.startAttempt(box, { as: "moved", kind: "dpop" }),
        Story.settle(),
        Auth.setRelayDpop(box, { accessToken: "saved-by-another-tab" }),
        Story.advance("3 seconds"),
        Auth.expectAttempt("moved", { sharedToken: { count: 1 } }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),

        // Wrong environmentId from relay /connect blocks with configuration without touching host.
        Auth.setRelayDpop(box, null),
        Auth.rememberCounts(box),
        Auth.setRelay(box, { environmentIdOverride: "wrong-relay-env" }),
        Auth.authorize(box, {
          mode: "dpop",
          expectFailure: { tag: "ConnectionBlockedError", reason: "configuration" },
        }),
        Auth.expectCounts(box, { hostHttpRequestsDelta: 0 }),
        Auth.setRelay(box, { environmentIdOverride: null }),
      );
    },
  );

  it.effect(
    "preserves live WS on failed HTTP DPoP refresh, evicts failed coalesced flights, handles session-pending, and isolates cloud accounts",
    () => {
      const box = Story.Host.define("env-dpop-faults", {
        label: "Fault DPoP Box",
        httpBaseUrl: "https://deep-relay.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-dpop-failure-isolation-and-accounts",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        // Failing HTTP DPoP refresh leaves live WS intact (gen 1, 0 new sockets).
        Auth.setRelayDpop(box, null),
        Auth.rememberCounts(box),
        Auth.setRelay(box, { connectFault: { kind: "unavailable", status: 503 } }),
        Auth.fetchSessionState(box, { expectFailure: true }),
        Auth.expectCounts(box, { socketsDelta: 0 }),
        Story.Client.expectConnected(box, { generation: 1 }),

        // 6-way failed renewal shares 1 relay call and evicts the failed flight so recovery succeeds.
        Auth.rememberCounts(box),
        Auth.startAttempt(box, { as: "fail-batch", kind: "dpop-http", count: 6 }),
        Auth.expectAttempt("fail-batch", { failed: {} }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),
        Auth.setRelay(box, { connectFault: null }),
        Auth.authorize(box, { mode: "dpop-http", expectTruthyToken: true }),

        // Pending cloud session surfaces transient session-pending; account switch isolates tokens.
        Auth.setRelayDpop(box, null),
        Auth.setCloudState("pending"),
        Auth.authorize(box, {
          mode: "dpop-http",
          expectFailure: { tag: "ConnectionTransientError", reason: "session-pending" },
        }),
        Story.advance("30 seconds"),
        Auth.authorize(box, {
          mode: "dpop-http",
          expectFailure: {
            tag: "ConnectionTransientError",
            reason: "session-pending",
            failureCause: "sign_in_missing",
          },
        }),
        Story.Relay.signIn("account-1"),
        Auth.authorize(box, { mode: "dpop-http", saveTokenAs: "acct-1" }),
        Story.Relay.signIn("account-2"),
        Auth.authorize(box, { mode: "dpop-http", expectDifferentTokenFrom: "acct-1" }),
      );
    },
  );

  it.effect(
    "runs proactive relay DPoP renewal 60s before expiry and retries after 5s on 503",
    () => {
      const box = Story.Host.define("env-dpop-proactive-relay", {
        label: "Proactive Relay Box",
        httpBaseUrl: "https://deep-relay.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "proactive-relay-dpop-renewal",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        Auth.setRelayDpop(box, { expiresInMs: 120_000 }),
        Auth.rememberCounts(box),
        Auth.setRelay(box, { connectFault: { kind: "unavailable", status: 503 } }),
        Auth.startProactiveRenewal(box, { mode: "relay" }),
        Story.advance("59 seconds"),
        Auth.expectCounts(box, { relayConnectsDelta: 0 }),
        Story.advance("1 second"),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),
        Auth.setRelay(box, { connectFault: null }),
        Story.advance("5 seconds"),
        Auth.expectCounts(box, { relayConnectsDelta: 2 }),
      );
    },
  );

  it.effect(
    "runs proactive direct DPoP renewal and keeps retrying past expiry until host recovers",
    () => {
      const box = Story.Host.define("env-dpop-proactive-direct", {
        label: "Proactive Direct Box",
        httpBaseUrl: "https://deep-direct.example.test",
        dpopEnabled: true,
      });
      const directRenewId = `direct-renew:${box.environmentId}`;

      return Story.make({ name: "proactive-direct-dpop-renewal", hosts: [box] })(
        Auth.seedDirectDpop(box, {
          connectionId: directRenewId,
          accessToken: "direct-expiring-token",
          expiresInMs: 90_000,
        }),
        Auth.rememberCounts(box),
        Auth.setHostFault(box, { tokenExchange: { networkError: true } }),
        Auth.startProactiveRenewal(box, { mode: "direct", connectionId: directRenewId }),
        Story.advance("30 seconds"),
        Auth.expectCounts(box, { tokenExchangesGreaterThan: 0 }),
        Auth.rememberCounts(box),
        Story.advance("70 seconds"),
        Auth.expectCounts(box, { tokenExchangesGreaterThan: 0 }),
        Auth.setHostFault(box, { tokenExchange: null }),
        Story.advance("60 seconds"),
        Auth.expectDpopCache(box, {
          connectionId: directRenewId,
          directRenewedFrom: "direct-expiring-token",
        }),
      );
    },
  );

  it.effect("a watched access list waits on each new socket, unless Settings reads it", () => {
    const box = Story.Host.define("env-access-list", {
      label: "Access List",
      httpBaseUrl: "http://192.168.1.68:3773",
    });
    const launchQuiet = Deferred.makeUnsafe<void>();
    const registry = AtomRegistry.make();
    const target = { environmentId: box.environmentId, input: null };
    let atoms!: ReturnType<typeof createAuthEnvironmentAtoms>;
    let lists!: RpcStreamRecorder<unknown>;
    let unwatch = () => {};
    let leaveSettings = () => {};
    const watch = Story.do("the watcher mounts", () => {
      unwatch = registry.mount(atoms.watchedAccessChanges(target));
    });
    /** As the watcher's component does, which shows only for a connected host. */
    const reconnect = (generation: number) => [
      Story.do("the host disconnects, and the watcher goes", (state) => {
        unwatch();
        return reconnectHost(state, box, { minGeneration: generation });
      }),
      watch,
    ];
    const expectLists = (total: number, active: number) => [
      Story.settle(12),
      Story.do(`${total} access lists asked for, ${active} open`, () => {
        expect([lists.all.length, lists.activeCount()]).toEqual([total, active]);
      }),
    ];
    const answer = Story.do("the host answers with its list", () => {
      lists.all.at(-1)?.send({
        version: 1,
        revision: lists.all.length,
        type: "snapshot",
        payload: { pairingLinks: [], clientSessions: [] },
      });
    });
    const expectRevision = (revision: number | null) => [
      Story.settle(12),
      Story.do(`the watcher has list ${revision}`, () => {
        const list = registry.get(atoms.watchedAccessChanges(target));
        expect(AsyncResult.getOrElse(list, () => null)?.revision ?? null).toBe(revision);
      }),
    ];
    return Story.make({ name: "watched-access-list", hosts: [box] })(
      Story.do("set up", (state) =>
        Effect.gen(function* () {
          lists = yield* recordRpcStream(state.host(box), WS_METHODS.subscribeAuthAccess);
          atoms = createAuthEnvironmentAtoms(yield* makeAtomRuntime(state), {
            beforeWatchedAccess: Effect.all(
              [Deferred.await(launchQuiet), Effect.sleep("2 seconds")],
              { concurrency: "unbounded", discard: true },
            ),
          });
        }),
      ),
      // A cold launch.
      Story.Client.registerBearer(box),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      watch,
      Story.advance("5 seconds"),
      ...expectLists(0, 0),
      Story.do("the launch is quiet", () => Deferred.succeed(launchQuiet, undefined)),
      ...expectLists(1, 1),
      answer,
      ...expectRevision(1),

      // A short trip to the background, with a socket that is still there.
      Story.Network.wakeup("application-active-probe"),
      Story.advance("5 seconds"),
      Story.Client.expectConnected(box, { generation: 1 }),
      ...expectLists(1, 1),

      // The old list can hold a request that was answered meanwhile, so it must not come back.
      ...reconnect(2),
      ...expectRevision(null),
      Story.advance("1900 millis"),
      ...expectLists(1, 0),
      // Gone again before the list was asked for: the wait starts over.
      ...reconnect(3),
      Story.advance("1900 millis"),
      ...expectLists(1, 0),
      Story.advance("100 millis"),
      ...expectLists(2, 1),
      answer,
      ...expectRevision(2),

      // A resume can replace the socket while the host stays connected, and the watcher mounted.
      Story.Host.setProbeBehavior(box, { mode: "ok", delay: "5 seconds" }),
      Story.Network.wakeup("application-active-probe"),
      Story.advance("200 millis"),
      Story.Client.awaitConnected(box, { minGeneration: 4 }),
      Story.Host.setProbeBehavior(box, { mode: "ok" }),
      ...expectLists(2, 0),

      // Settings does not wait, and the watcher then shares its list.
      Story.do("Settings opens", () => {
        leaveSettings = registry.mount(atoms.accessChanges(target));
      }),
      ...expectLists(3, 1),
      Story.advance("5 seconds"),
      ...expectLists(3, 1),
      ...reconnect(5),
      ...expectLists(4, 1),
      Story.do("Settings closes", () => leaveSettings()),
      ...reconnect(6),
      ...expectLists(4, 0),

      // Nothing is left waiting.
      Story.do("the app closes", () => registry.dispose()),
      Story.advance("5 seconds"),
      ...expectLists(4, 0),
    );
  });
});
