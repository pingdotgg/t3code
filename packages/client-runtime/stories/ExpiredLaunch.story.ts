import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";

import * as TokenStore from "../src/authorization/tokenStore.ts";
import { Connection } from "../testkit/story/Connection.ts";
import { Auth } from "../testkit/story/Auth.ts";
import type { ClientStoryState, HostRef } from "../testkit/story/Runner.ts";
import * as Story from "../testkit/story/Story.ts";

const account = {
  accountId: "account-1",
  clerkToken: ['{"alg":"RS256"}', '{"sub":"account-1"}', "signature"]
    .map((part) => Base64Url.encode(part))
    .join("."),
};
const HOUR_MS = 3_600_000;

describe("Spec: a launch after every T3 Connect credential expired", () => {
  const box = (index: number) =>
    Story.Host.define(`env-away-${index}`, {
      label: `Box ${index}`,
      httpBaseUrl: `https://away-${index}.example.test`,
      dpopEnabled: true,
      capabilities: {
        repositoryIdentity: true,
        connectSessionRenewal: true,
        connectCredentialSocket: true,
      },
    });
  const boxes = Array.from({ length: 8 }, (_, index) => box(index + 1));

  const start = (name: string, hosts: ReadonlyArray<HostRef>, renewAheadMs?: number) =>
    [
      Story.make({
        name,
        initialCloudAccount: account,
        hosts: [...hosts],
        ...(renewAheadMs === undefined ? {} : { connection: { renewAheadMs } }),
      }),
      [
        Story.do("a current relay and current hosts", (state) => {
          state.relay.batches = true;
          state.relay.sendsDescriptors = true;
        }),
        ...hosts.map((host) => Story.Relay.linkHost(host)),
        ...hosts.map((host) => Story.Client.registerRelay(host)),
        Story.settle(),
        ...hosts.map((host) => Story.Client.awaitConnected(host, { minGeneration: 1 })),
      ],
    ] as const;

  let requests = 0;
  let batches = 0;
  const hostRequests = (state: ClientStoryState, hosts: ReadonlyArray<HostRef>) =>
    hosts.flatMap((host) => state.host(host).httpRequests.map((request) => request.pathname));
  const mark = (hosts: ReadonlyArray<HostRef>) =>
    Story.do("mark requests", (state) => {
      requests = hostRequests(state, hosts).length;
      batches = state.relay.batchCalls.length;
    });
  const batchesSince = (state: ClientStoryState) => state.relay.batchCalls.slice(batches);

  /** The app was away for over an hour, and starts again before Clerk has loaded. */
  const relaunch = (hosts: ReadonlyArray<HostRef>) => [
    Story.advance("12 seconds"),
    Story.do("time passes while the app is closed", (state) => {
      state.platform.setClerkLoaded(false);
      for (const host of hosts) {
        const token = state.storage.dpopTokens.get(host.environmentId)!;
        state.storage.dpopTokens.set(
          host.environmentId,
          new TokenStore.RemoteDpopAccessToken({ ...token, expiresAtEpochMs: 0 }),
        );
      }
      state.relay.expireAccessTokens();
    }),
    mark(hosts),
    Story.Client.restart(),
  ];

  it.effect("connects every machine with one kind of request and no wait for Clerk", () => {
    const [story, connected] = start("expired-launch", boxes);
    return story(
      ...connected,
      ...relaunch(boxes),
      ...boxes.map((host) => Story.Client.awaitConnected(host, { minGeneration: 1 })),
      Story.settle(),
      Story.do("the relay was asked in batches, and the hosts only for sockets", (state) => {
        const sent = batchesSince(state);
        expect(sent.map(({ environmentIds }) => environmentIds.length)).toEqual([6, 2]);
        expect(new Set(sent.map(({ accessToken }) => accessToken))).toEqual(
          new Set(["relay-device-1"]),
        );
        const sinceLaunch = hostRequests(state, boxes).slice(requests);
        for (const path of ["/oauth/token", "/api/auth/websocket-ticket/rpc"]) {
          expect(sinceLaunch).not.toContain(path);
        }
        for (const host of boxes) {
          const token = state.storage.dpopTokens.get(host.environmentId)!;
          expect(token.expiresAtEpochMs).toBeGreaterThan(0);
          expect(token.accessToken).toMatch(/^access-/u);
          const url = new URL(state.host(host).sockets.at(-1)!.url);
          // The device credential names the sign-in, so this session can outlive a relay outage.
          expect(url.searchParams.get("account_session")).toBe("sign-in-1");
        }
      }),
    );
  });

  it.effect("waits for Clerk once the sign-in behind the device credential has ended", () => {
    const [host] = boxes;
    const [story, connected] = start("expired-launch-signed-out", [host!]);
    return story(
      ...connected,
      Story.do("the account signs this device out elsewhere", (state) => {
        state.relay.signInLive = false;
      }),
      ...relaunch([host!]),
      Story.settle(),
      Story.do("nothing connects before Clerk answers", (state) => {
        expect(batchesSince(state)).toHaveLength(1);
        expect(state.host(host!).sockets).toHaveLength(1);
        state.platform.setClerkLoaded(true);
      }),
      Story.Client.awaitConnected(host!, { minGeneration: 1 }),
      Story.do("the refused credential is gone", (state) => {
        expect(batchesSince(state).map(({ accessToken }) => accessToken)).toEqual([
          "relay-device-1",
          expect.stringMatching(/^relay-dpop-access-/u),
        ]);
      }),
    );
  });

  it.effect("redeems the same credential over HTTP when the host takes none on a socket", () => {
    const [host] = boxes;
    const [story, connected] = start("credential-socket-refused", [host!]);
    return story(
      ...connected,
      ...relaunch([host!]),
      Connection.setEndpoint(host!, { credentialSockets: "refused" }),
      Story.Client.awaitConnected(host!, { minGeneration: 1 }),
      Story.do("one credential, redeemed once, then a ticket", (state) => {
        expect(batchesSince(state)).toHaveLength(1);
        expect(
          hostRequests(state, [host!])
            .slice(requests)
            .filter((path) => path !== "/.well-known/t3/environment"),
        ).toEqual(["/oauth/token", "/api/auth/websocket-ticket/rpc"]);
      }),
      // The next connects go straight to the way that works.
      Auth.setRelayDpop(host!, { expiresInMs: -1_000 }),
      Story.Host.dropSockets(host!, { code: 1012 }),
      Story.Client.awaitPhase(host!, "backoff"),
      Story.Client.retryNow(host!),
      Story.Client.awaitConnected(host!, { minGeneration: 2 }),
      Story.do("no further socket carried a credential", (state) => {
        const withCredential = state
          .host(host!)
          .sockets.filter(({ url }) => url.includes("connectCredential="));
        expect(withCredential).toHaveLength(2);
      }),
    );
  });

  it.effect("gives the open session and its connection the token the socket handed over", () => {
    const [host] = boxes;
    const [story, connected] = start("credential-socket-authorization", [host!]);
    return story(
      ...connected,
      Auth.setRelayDpop(host!, null),
      Story.do("the authorization a session opened with is the delivered one", (state) =>
        Effect.gen(function* () {
          const socket = yield* state
            .auth()
            .authorizeDpop({ expectedEnvironmentId: host!.environmentId });
          if (!("withCredential" in socket)) return expect.unreachable("No credential socket");
          const opened = (yield* socket.withCredential).httpAuthorization;
          expect(opened).toMatchObject({ accessToken: "", expiresAtEpochMs: 0 });
          yield* socket.deliver({
            access_token: "delivered",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "DPoP",
            expires_in: 3_600,
            scope: "orchestration:read",
          });
          expect(opened).toMatchObject({ _tag: "Dpop", accessToken: "delivered" });
        }),
      ),
    );
  });

  it.effect("keeps a token it cannot save, and saves it later unless it was removed", () => {
    const [saved, removed] = boxes;
    const hosts = [saved!, removed!];
    const [story, connected] = start("token-save-fails", hosts);
    const http = (host: HostRef) => (state: ClientStoryState) =>
      state
        .auth()
        .authorizeDpopHttp({ expectedEnvironmentId: host.environmentId })
        .pipe(Effect.map(({ httpAuthorization }) => httpAuthorization.accessToken));
    const tokenOf = (state: ClientStoryState, host: HostRef) =>
      state.storage.dpopTokens.get(host.environmentId)?.accessToken;
    let kept = "";
    return story(
      ...connected,
      ...relaunch(hosts),
      Story.do("the Keychain locks", (state) => {
        state.storage.failsTokenSaves = true;
      }),
      ...hosts.map((host) => Story.Client.awaitConnected(host, { minGeneration: 1 })),
      Story.settle(),
      Story.do("requests use the token of the live socket", (state) =>
        Effect.gen(function* () {
          kept = yield* http(saved!)(state);
          expect(kept).toMatch(/^access-/u);
          expect(tokenOf(state, saved!)).not.toBe(kept);
          expect(yield* http(saved!)(state)).toBe(kept);
          expect(batchesSince(state)).toHaveLength(1);
          expect(state.host(saved!).sockets).toHaveLength(2);
        }),
      ),
      Story.advance("31 seconds"),
      Story.do("still locked, then open", (state) => {
        expect(tokenOf(state, saved!)).not.toBe(kept);
        state.storage.failsTokenSaves = false;
        // Removed meanwhile, such as with its machine.
        state.storage.dpopTokens.delete(removed!.environmentId);
      }),
      Story.advance("31 seconds"),
      Story.do("saved, and the removed one stays gone", (state) => {
        expect(tokenOf(state, saved!)).toBe(kept);
        expect(tokenOf(state, removed!)).toBeUndefined();
      }),
    );
  });

  it.effect("a retried save leaves a token that another tab saved meanwhile", () => {
    const host = boxes[0]!;
    const [story, connected] = start("token-save-other-tab", [host]);
    return story(
      ...connected,
      ...relaunch([host]),
      Story.do("the save fails", (state) => {
        state.storage.failsTokenSaves = true;
      }),
      Story.Client.awaitConnected(host, { minGeneration: 1 }),
      Story.settle(),
      Story.do("another tab renews, and this one still has its old copy", (state) => {
        const { storage } = state;
        storage.failsTokenSaves = false;
        storage.cachedDpopTokens = new Map(storage.dpopTokens);
        const old = storage.dpopTokens.get(host.environmentId)!;
        storage.dpopTokens.set(
          host.environmentId,
          new TokenStore.RemoteDpopAccessToken({
            ...old,
            accessToken: "other-tab",
            expiresAtEpochMs: 24 * HOUR_MS,
          }),
        );
      }),
      Story.advance("31 seconds"),
      Story.do("this tab goes on with that token", (state) =>
        Effect.gen(function* () {
          expect(state.storage.dpopTokens.get(host.environmentId)?.accessToken).toBe("other-tab");
          const http = yield* state
            .auth()
            .authorizeDpopHttp({ expectedEnvironmentId: host.environmentId });
          expect(http.httpAuthorization.accessToken).toBe("other-tab");
        }),
      ),
    );
  });

  it.effect("the retry of an earlier sign-in leaves the next one's unsaved token alone", () => {
    const host = boxes[0]!;
    const [story, connected] = start("token-save-next-sign-in", [host]);
    const authorize = (state: ClientStoryState, rejectedAccessToken?: string) =>
      state
        .auth()
        .authorizeDpopHttp({
          expectedEnvironmentId: host.environmentId,
          ...(rejectedAccessToken === undefined ? {} : { rejectedAccessToken }),
        })
        .pipe(Effect.map(({ httpAuthorization }) => httpAuthorization.accessToken));
    let first = "";
    let second = "";
    return story(
      ...connected,
      ...relaunch([host]),
      Story.do("the save fails", (state) => {
        state.storage.failsTokenSaves = true;
      }),
      Story.Client.awaitConnected(host, { minGeneration: 1 }),
      Story.settle(),
      Story.do("the first sign-in has an unsaved token", (state) =>
        Effect.map(authorize(state), (token) => {
          first = token;
          state.platform.setClerkLoaded(true);
        }),
      ),
      Story.advance("20 seconds"),
      Story.do("the account signs in again and its save fails too", (state) =>
        Effect.gen(function* () {
          state.platform.signInCloud(account.accountId, account.clerkToken);
          second = yield* authorize(state, first);
          expect(second).not.toBe(first);
        }),
      ),
      Story.advance("15 seconds"),
      Story.do("past the first retry it still has its token", (state) =>
        Effect.gen(function* () {
          expect(yield* authorize(state)).toBe(second);
          state.storage.failsTokenSaves = false;
        }),
      ),
      Story.advance("20 seconds"),
      Story.do("and its own retry saves it", (state) => {
        expect(state.storage.dpopTokens.get(host.environmentId)?.accessToken).toBe(second);
      }),
    );
  });

  it.effect("renews live machines early and together, and spaces out its retries", () => {
    const pair = boxes.slice(0, 2);
    const [story, connected] = start("early-renewal", pair, HOUR_MS / 2);
    return story(
      ...connected,
      Story.do("wait for others as a real client does", (state) => {
        state.relay.connectBatchWindow = "10 millis";
      }),
      Story.Client.restart(),
      ...pair.map((host) => Story.Client.awaitConnected(host, { minGeneration: 1 })),
      mark(pair),
      Story.advance("29 minutes"),
      Story.do("not yet", (state) => expect(batchesSince(state)).toHaveLength(0)),
      Story.advance("70 seconds"),
      Story.do("both in one request, on the sockets they had", (state) => {
        expect(batchesSince(state).map(({ environmentIds }) => environmentIds.length)).toEqual([2]);
        for (const host of pair) expect(state.host(host).sockets).toHaveLength(2);
        for (const host of pair) {
          state.relay.environments.get(host.environmentId)!.connectFault = {
            kind: "unavailable",
          };
        }
      }),
      mark(pair),
      Story.advance("31 minutes"),
      Story.advance("13 minutes"),
      Story.do("a failed renewal is repeated every few minutes, not seconds", (state) => {
        expect(batchesSince(state)).toHaveLength(3);
        for (const host of pair) {
          expect(state.host(host).sockets).toHaveLength(2);
          state.relay.environments.get(host.environmentId)!.connectFault = null;
        }
      }),
      Story.advance("6 minutes"),
      Story.do("and works again before anything expired", (state) => {
        expect(batchesSince(state)).toHaveLength(4);
      }),
    );
  });
});
