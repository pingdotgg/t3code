import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type RelayDpopAccessTokenScope,
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
  RelayMobileRegistrationScope,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import * as TestClock from "effect/testing/TestClock";
import * as Option from "effect/Option";
import { makeConnectBatcher } from "./connectBatch.ts";
import * as ManagedRelay from "./managedRelay.ts";
import * as RpcHttp from "../rpc/http.ts";

function layerManagedRelayTest(
  fetchFn: typeof globalThis.fetch,
  relayUrl = "https://relay.example.test",
  accessTokenStore?: ManagedRelay.ManagedRelayAccessTokenStore,
  appState?: ManagedRelay.ManagedRelayClientLayerOptions["appState"],
) {
  const layerHttpClient = RpcHttp.layerRemoteHttpClient(fetchFn);
  const layerSigner = Layer.succeed(
    ManagedRelay.ManagedRelayDpopSigner,
    ManagedRelay.ManagedRelayDpopSigner.of({
      thumbprint: Effect.succeed("client-thumbprint"),
      createProof: (input: ManagedRelay.ManagedRelayDpopProofInput) =>
        Effect.succeed(`proof:${input.url}`),
    }),
  );
  return ManagedRelay.layer({
    relayUrl,
    clientId: "t3-mobile",
    ...(accessTokenStore ? { accessTokenStore } : {}),
    ...(appState ? { appState } : {}),
  }).pipe(Layer.provide(layerSigner), Layer.provide(layerHttpClient));
}

function clerkToken(subject: string, nonce: string): string {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `${encode({ alg: "RS256" })}.${encode({ sub: subject, nonce })}.c2lnbmF0dXJl`;
}

describe("ManagedRelayClient", () => {
  it.effect("rejects unsafe relay URLs before sending credentials", () => {
    let requestCount = 0;
    const fetchFn = (() => {
      requestCount += 1;
      return Promise.resolve(Response.json({}));
    }) satisfies typeof globalThis.fetch;

    return Effect.gen(function* () {
      const relayClient = yield* ManagedRelay.ManagedRelayClient;
      const error = yield* relayClient
        .listEnvironments({ clerkToken: "clerk-token" })
        .pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "ManagedRelayUrlInvalidError",
        relayUrl: "http://relay.example.test",
        message: "Relay URL must be a secure absolute HTTPS origin.",
      });
      expect(requestCount).toBe(0);
    }).pipe(Effect.provide(layerManagedRelayTest(fetchFn, "http://relay.example.test")));
  });

  it.effect("uses a cached token while another scope waits for an exchange", () => {
    const exchangeStarted = Promise.withResolvers<void>();
    const releaseExchange = Promise.withResolvers<void>();
    let tokenExchangeCount = 0;
    const statusTokens: Array<string | null> = [];
    let persistedTokens: ReadonlyArray<ManagedRelay.ManagedRelayAccessTokenCacheEntry> = [
      {
        accountId: "user-1",
        clientId: "t3-mobile",
        relayUrl: "https://relay.example.test",
        thumbprint: "client-thumbprint",
        scopes: [RelayEnvironmentStatusScope],
        accessToken: "cached-status-token",
        expiresAtMillis: Number.MAX_SAFE_INTEGER,
      },
    ];
    const accessTokenStore: ManagedRelay.ManagedRelayAccessTokenStore = {
      load: Effect.sync(() => persistedTokens),
      save: (entries) =>
        Effect.sync(() => {
          persistedTokens = entries;
        }),
      clear: Effect.sync(() => {
        persistedTokens = [];
      }),
    };
    const fetchFn = ((input, init) => {
      if (String(input).endsWith("/v1/client/dpop-token")) {
        tokenExchangeCount += 1;
        exchangeStarted.resolve();
        return releaseExchange.promise.then(() =>
          Response.json({
            access_token: "expanded-scope-token",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "DPoP",
            expires_in: 1_800,
            scope: `${RelayEnvironmentStatusScope} ${RelayEnvironmentConnectScope}`,
          }),
        );
      }
      statusTokens.push(new Headers(init?.headers).get("authorization"));
      return Promise.resolve(
        Response.json({
          environmentId: "env-1",
          endpoint: {
            httpBaseUrl: "https://desktop.example.test/",
            wsBaseUrl: "wss://desktop.example.test/ws",
            providerKind: "cloudflare_tunnel",
          },
          status: "online",
          checkedAt: "2026-09-04T00:00:00.000Z",
        }),
      );
    }) satisfies typeof globalThis.fetch;

    return Effect.gen(function* () {
      const relayClient = yield* ManagedRelay.ManagedRelayClient;
      const statusInput = {
        clerkToken: clerkToken("user-1", "session-1"),
        scopes: [RelayEnvironmentStatusScope],
        environmentId: EnvironmentId.make("env-1"),
      } as const;
      const expandedScopeInput = {
        ...statusInput,
        scopes: [RelayEnvironmentStatusScope, RelayEnvironmentConnectScope],
      } as const;
      const firstMiss = yield* relayClient
        .getEnvironmentStatus(expandedScopeInput)
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => exchangeStarted.promise);
      const secondMiss = yield* relayClient
        .getEnvironmentStatus(expandedScopeInput)
        .pipe(Effect.forkChild);

      const status = yield* relayClient.getEnvironmentStatus(statusInput);
      expect(status.status).toBe("online");
      expect(statusTokens).toEqual(["DPoP cached-status-token"]);

      releaseExchange.resolve();
      yield* Fiber.join(firstMiss);
      yield* Fiber.join(secondMiss);
      expect(tokenExchangeCount).toBe(1);
      expect(persistedTokens.map((token) => token.accessToken)).toEqual([
        "cached-status-token",
        "expanded-scope-token",
      ]);
      yield* relayClient.resetTokenCache;
      expect(persistedTokens).toEqual([]);
      yield* relayClient.getEnvironmentStatus(expandedScopeInput);
      expect(tokenExchangeCount).toBe(2);
    }).pipe(
      Effect.ensuring(Effect.sync(() => releaseExchange.resolve())),
      Effect.provide(layerManagedRelayTest(fetchFn, undefined, accessTokenStore)),
    );
  });

  it.effect("reuses a persisted token across runtimes and Clerk session token rotation", () => {
    let tokenExchangeCount = 0;
    let persistedTokens: ReadonlyArray<ManagedRelay.ManagedRelayAccessTokenCacheEntry> = [];
    const accessTokenStore: ManagedRelay.ManagedRelayAccessTokenStore = {
      load: Effect.sync(() => persistedTokens),
      save: (entries) =>
        Effect.sync(() => {
          persistedTokens = entries;
        }),
      clear: Effect.sync(() => {
        persistedTokens = [];
      }),
    };
    const fetchFn = ((input) => {
      const url = String(input);
      if (url.endsWith("/v1/client/dpop-token")) {
        tokenExchangeCount += 1;
        return Promise.resolve(
          Response.json({
            access_token: "persisted-relay-token",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "DPoP",
            expires_in: 1_800,
            scope: RelayEnvironmentStatusScope,
          }),
        );
      }
      return Promise.resolve(
        Response.json({
          environmentId: "env-1",
          endpoint: {
            httpBaseUrl: "https://desktop.example.test/",
            wsBaseUrl: "wss://desktop.example.test/ws",
            providerKind: "cloudflare_tunnel",
          },
          status: "online",
          checkedAt: "2026-06-05T20:00:00.000Z",
          descriptor: {
            environmentId: "env-1",
            label: "Desktop",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          },
        }),
      );
    }) satisfies typeof globalThis.fetch;
    const statusInput = (token: string) =>
      ({
        clerkToken: token,
        scopes: [RelayEnvironmentStatusScope],
        environmentId: EnvironmentId.make("env-1"),
      }) as const;

    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const relayClient = yield* ManagedRelay.ManagedRelayClient;
        yield* relayClient.getEnvironmentStatus(statusInput(clerkToken("user-1", "session-1")));
      }).pipe(Effect.provide(layerManagedRelayTest(fetchFn, undefined, accessTokenStore)));

      expect(tokenExchangeCount).toBe(1);
      expect(persistedTokens).toHaveLength(1);

      yield* Effect.gen(function* () {
        const relayClient = yield* ManagedRelay.ManagedRelayClient;
        yield* relayClient.getEnvironmentStatus(statusInput(clerkToken("user-1", "session-2")));
      }).pipe(Effect.provide(layerManagedRelayTest(fetchFn, undefined, accessTokenStore)));

      expect(tokenExchangeCount).toBe(1);
    });
  });

  it.effect("refreshes a persisted DPoP token once when the relay rejects it", () => {
    let tokenExchangeCount = 0;
    const statusTokens: Array<string | null> = [];
    let persistedTokens: ReadonlyArray<ManagedRelay.ManagedRelayAccessTokenCacheEntry> = [
      {
        accountId: "user-1",
        clientId: "t3-mobile",
        relayUrl: "https://relay.example.test",
        thumbprint: "client-thumbprint",
        scopes: [RelayEnvironmentStatusScope],
        accessToken: "stale-relay-token",
        expiresAtMillis: Number.MAX_SAFE_INTEGER,
      },
    ];
    const accessTokenStore: ManagedRelay.ManagedRelayAccessTokenStore = {
      load: Effect.sync(() => persistedTokens),
      save: (entries) =>
        Effect.sync(() => {
          persistedTokens = entries;
        }),
      clear: Effect.sync(() => {
        persistedTokens = [];
      }),
    };
    const fetchFn = ((input, init) => {
      const url = String(input);
      if (url.endsWith("/v1/client/dpop-token")) {
        tokenExchangeCount += 1;
        return Promise.resolve(
          Response.json({
            access_token: "fresh-relay-token",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "DPoP",
            expires_in: 1_800,
            scope: RelayEnvironmentStatusScope,
          }),
        );
      }

      const authorization = new Headers(init?.headers).get("authorization");
      statusTokens.push(authorization);
      if (authorization === "DPoP stale-relay-token") {
        return Promise.resolve(
          Response.json(
            {
              _tag: "RelayAuthInvalidError",
              code: "auth_invalid",
              reason: "invalid_bearer",
              traceId: "trace-stale-token",
            },
            { status: 401 },
          ),
        );
      }
      return Promise.resolve(
        Response.json({
          environmentId: "env-1",
          endpoint: {
            httpBaseUrl: "https://desktop.example.test/",
            wsBaseUrl: "wss://desktop.example.test/ws",
            providerKind: "cloudflare_tunnel",
          },
          status: "online",
          checkedAt: "2026-06-05T20:00:00.000Z",
          descriptor: {
            environmentId: "env-1",
            label: "Desktop",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          },
        }),
      );
    }) satisfies typeof globalThis.fetch;

    return Effect.gen(function* () {
      const relayClient = yield* ManagedRelay.ManagedRelayClient;
      const result = yield* relayClient.getEnvironmentStatus({
        clerkToken: clerkToken("user-1", "session-1"),
        scopes: [RelayEnvironmentStatusScope],
        environmentId: EnvironmentId.make("env-1"),
      });

      expect(result.status).toBe("online");
      expect(statusTokens).toEqual(["DPoP stale-relay-token", "DPoP fresh-relay-token"]);
      expect(tokenExchangeCount).toBe(1);
      expect(persistedTokens).toMatchObject([
        {
          accessToken: "fresh-relay-token",
        },
      ]);
    }).pipe(Effect.provide(layerManagedRelayTest(fetchFn, undefined, accessTokenStore)));
  });

  it.effect("exchanges tokens for different scopes side by side, and shares each of them", () => {
    const exchanges: Array<{ readonly scope: string; readonly answer: (ok: boolean) => void }> = [];
    const arrivals = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
    const arrival = (index: number) => Effect.promise(() => arrivals[index]!.promise);
    const saves: Array<number> = [];
    const fetchFn = ((input, init) => {
      if (!String(input).endsWith("/v1/client/dpop-token")) {
        return Promise.resolve(
          Response.json({
            environmentId: "env-1",
            endpoint: {
              httpBaseUrl: "https://desktop.example.test/",
              wsBaseUrl: "wss://desktop.example.test/ws",
              providerKind: "cloudflare_tunnel",
            },
            status: "online",
            checkedAt: "2026-09-04T00:00:00.000Z",
          }),
        );
      }
      const body =
        init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init?.body);
      const scope = new URLSearchParams(body).get("scope") ?? "";
      return new Promise<Response>((resolve) => {
        exchanges.push({
          scope,
          answer: (ok) =>
            resolve(
              ok
                ? Response.json({
                    access_token: `token-${exchanges.length}`,
                    issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
                    token_type: "DPoP",
                    expires_in: 1_800,
                    scope,
                  })
                : new Response("unavailable", { status: 503 }),
            ),
        });
        arrivals[exchanges.length - 1]!.resolve();
      });
    }) satisfies typeof globalThis.fetch;

    return Effect.gen(function* () {
      const relayClient = yield* ManagedRelay.ManagedRelayClient;
      const request = (...scopes: ReadonlyArray<RelayDpopAccessTokenScope>) =>
        relayClient
          .getEnvironmentStatus({
            clerkToken: clerkToken("user-1", "session-1"),
            scopes,
            environmentId: EnvironmentId.make("env-1"),
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
      const first = yield* request(RelayEnvironmentStatusScope, RelayEnvironmentConnectScope);
      const covered = yield* request(RelayEnvironmentConnectScope);
      const other = yield* request(RelayMobileRegistrationScope);
      yield* arrival(1);
      expect(exchanges.map(({ scope }) => scope)).toEqual([
        `${RelayEnvironmentStatusScope} ${RelayEnvironmentConnectScope}`,
        RelayMobileRegistrationScope,
      ]);
      exchanges[1]!.answer(true);
      yield* Fiber.join(other);

      // Whoever started an exchange can give up without failing the others that wait for it. If it
      // fails, they ask once themselves.
      yield* Fiber.interrupt(first);
      exchanges[0]!.answer(false);
      yield* arrival(2);
      expect(exchanges[2]!.scope).toBe(RelayEnvironmentConnectScope);

      // What an exchange under way brings after a sign-out is not kept.
      yield* relayClient.resetTokenCache;
      exchanges[2]!.answer(true);
      yield* Fiber.join(covered);
      const next = yield* request(RelayEnvironmentConnectScope);
      yield* arrival(3);
      expect(saves).toEqual([1]);
      exchanges[3]!.answer(true);
      yield* Fiber.join(next);
    }).pipe(
      Effect.provide(
        layerManagedRelayTest(fetchFn, undefined, {
          load: Effect.succeed([]),
          save: (entries) => Effect.sync(() => void saves.push(entries.length)),
          clear: Effect.void,
        }),
      ),
    );
  });

  describe("batched connects", () => {
    const boxes = ["a", "b", "c", "d", "e", "f", "g"].map((id) => EnvironmentId.make(`env-${id}`));
    const connection = (environmentId: EnvironmentId) => ({
      environmentId,
      endpoint: {
        httpBaseUrl: `https://${environmentId}.example.test`,
        wsBaseUrl: `wss://${environmentId}.example.test`,
        providerKind: "cloudflare_tunnel",
      },
      credential: `credential-${environmentId}`,
      expiresAt: "2026-06-06T00:00:00.000Z",
    });
    const deviceEntry: ManagedRelay.ManagedRelayAccessTokenCacheEntry = {
      accountId: "user-1",
      clientId: "t3-mobile",
      relayUrl: "https://relay.example.test",
      thumbprint: "client-thumbprint",
      scopes: [],
      accessToken: "device-credential",
      expiresAtMillis: Number.MAX_SAFE_INTEGER,
      device: { signInId: "sess_1", issuedAtMillis: 0 },
    };
    const makeStore = (initial: ReadonlyArray<ManagedRelay.ManagedRelayAccessTokenCacheEntry>) => {
      const store: ManagedRelay.ManagedRelayAccessTokenStore & { entries: typeof initial } = {
        entries: initial,
        load: Effect.sync(() => store.entries),
        save: (entries: typeof initial) =>
          Effect.sync(() => {
            store.entries = entries;
          }),
        clear: Effect.sync(() => {
          store.entries = [];
        }),
      };
      return store;
    };
    const makeRelay = (answer: (ids: ReadonlyArray<string>, token: string) => Response) => {
      const batches: Array<ReadonlyArray<string>> = [];
      const others: Array<string> = [];
      const fetchFn = ((input, init) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        return request.text().then((body) => {
          if (pathname !== "/v1/environments/connect") {
            others.push(pathname);
            return pathname === "/v1/client/dpop-token"
              ? Response.json({
                  access_token: "access-token",
                  issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
                  token_type: "DPoP",
                  expires_in: 1_800,
                  scope: "environment:connect",
                  ...(new URLSearchParams(body).get("sign_in_token") === "plain"
                    ? {
                        device_credential: {
                          credential: "new-device-credential",
                          sign_in_id: "sess_2",
                          expires_in: 86_400,
                        },
                      }
                    : {}),
                })
              : new Response(null, { status: 500 });
          }
          const { environmentIds } = JSON.parse(body) as {
            readonly environmentIds: ReadonlyArray<string>;
          };
          batches.push(environmentIds);
          return answer(
            environmentIds,
            (request.headers.get("authorization") ?? "").replace("DPoP ", ""),
          );
        });
      }) satisfies typeof globalThis.fetch;
      return { batches, others, fetchFn };
    };
    const connected = (ids: ReadonlyArray<string>) => ({
      results: ids.map((id) => ({
        environmentId: id,
        status: "connected",
        connection: connection(EnvironmentId.make(id)),
      })),
    });

    it.live(
      "asks again alone for a machine its batch left behind, and keeps failures apart",
      () => {
        const relay = makeRelay((ids) =>
          Response.json({
            results: ids.map((id) =>
              id === boxes[1] && ids.length > 1
                ? { environmentId: id, status: "unanswered" }
                : id === boxes[2]
                  ? {
                      environmentId: id,
                      status: "failed",
                      error: {
                        _tag: "RelayEnvironmentEndpointTimedOutError",
                        code: "environment_endpoint_timed_out",
                        traceId: "trace-1",
                      },
                    }
                  : connected([id]).results[0],
            ),
          }),
        );
        return Effect.gen(function* () {
          const client = yield* ManagedRelay.ManagedRelayClient;
          const results = yield* Effect.forEach(
            boxes,
            (environmentId) =>
              client
                .connectWithSavedAccess({ accountId: "user-1", environmentId, isConfirmed: true })
                .pipe(Effect.result),
            { concurrency: "unbounded" },
          );
          expect(relay.batches).toHaveLength(3);
          expect(relay.batches).toEqual(
            expect.arrayContaining([boxes.slice(0, 6), boxes.slice(6), [boxes[1]]]),
          );
          expect(relay.others).toEqual([]);
          for (const [index, result] of results.entries()) {
            if (index === 2) {
              expect(result).toMatchObject({
                _tag: "Failure",
                failure: { relayError: { _tag: "RelayEnvironmentEndpointTimedOutError" } },
              });
            } else {
              expect(result).toMatchObject({
                _tag: "Success",
                success: { value: { environmentId: boxes[index], signInId: "sess_1" } },
              });
            }
          }
        }).pipe(
          Effect.provide(layerManagedRelayTest(relay.fetchFn, undefined, makeStore([deviceEntry]))),
        );
      },
    );

    it.live("drops a device credential the relay refuses, and never uses another account's", () => {
      const store = makeStore([deviceEntry]);
      const relay = makeRelay(() =>
        Response.json(
          {
            _tag: "RelayAuthInvalidError",
            code: "auth_invalid",
            reason: "invalid_bearer",
            traceId: "trace-1",
          },
          { status: 401 },
        ),
      );
      return Effect.gen(function* () {
        const client = yield* ManagedRelay.ManagedRelayClient;
        const connect = (accountId: string) =>
          client.connectWithSavedAccess({ accountId, environmentId: boxes[0]!, isConfirmed: true });
        expect((yield* connect("user-2"))._tag).toBe("None");
        expect(relay.batches).toHaveLength(0);
        expect((yield* connect("user-1"))._tag).toBe("None");
        expect(store.entries).toEqual([]);
        expect((yield* connect("user-1"))._tag).toBe("None");
        expect(relay.batches).toHaveLength(1);
      }).pipe(Effect.provide(layerManagedRelayTest(relay.fetchFn, undefined, store)));
    });

    const makeAppState = (initial: string) => {
      const listeners = new Set<(state: string) => void>();
      let current = initial;
      return {
        current: () => current,
        onChange: (listener: (state: string) => void) => {
          listeners.add(listener);
          return () => void listeners.delete(listener);
        },
        moveTo: (state: string) => {
          current = state;
          for (const listener of listeners) listener(state);
        },
      };
    };

    it.effect("sends at once in the background, where the clock may not move", () => {
      const relay = makeRelay((ids) => Response.json(connected(ids)));
      const appState = makeAppState("background");
      return Effect.gen(function* () {
        const client = yield* ManagedRelay.ManagedRelayClient;
        appState.moveTo("active");
        appState.moveTo("background");
        yield* client.connectWithSavedAccess({
          accountId: "user-1",
          environmentId: boxes[0]!,
          isConfirmed: true,
        });
        expect(relay.batches).toEqual([[boxes[0]]]);
      }).pipe(
        Effect.provide(
          layerManagedRelayTest(relay.fetchFn, undefined, makeStore([deviceEntry]), appState),
        ),
      );
    });

    it.effect("shares a request at an Android launch, which starts in the background", () => {
      const relay = makeRelay((ids) => Response.json(connected(ids)));
      const launched = boxes.slice(0, 3);
      return Effect.gen(function* () {
        const client = yield* ManagedRelay.ManagedRelayClient;
        // Machines start one after another.
        const connects = yield* Effect.forEach(
          launched,
          (environmentId, index) =>
            client
              .connectWithSavedAccess({ accountId: "user-1", environmentId, isConfirmed: true })
              .pipe(Effect.delay(index)),
          { concurrency: "unbounded" },
        ).pipe(Effect.forkChild({ startImmediately: true }));
        for (let step = 0; step < 4; step += 1) yield* TestClock.adjust("5 millis");
        yield* Fiber.join(connects);
        expect(relay.batches).toEqual([launched]);
      }).pipe(
        Effect.provide(
          layerManagedRelayTest(
            relay.fetchFn,
            undefined,
            makeStore([deviceEntry]),
            makeAppState("background"),
          ),
        ),
      );
    });

    it.effect("a caller interrupted at any step leaves no batch that is never sent", () =>
      Effect.gen(function* () {
        const turns = (count: number) =>
          Effect.forEach(Array.from({ length: count }), () => Effect.yieldNow, { discard: true });
        for (let step = 0; step < 40; step += 1) {
          const connect = makeConnectBatcher<string, never>({
            gathered: Effect.void,
            scope: yield* Effect.scope,
          });
          const send = (ids: ReadonlyArray<EnvironmentId>) =>
            Effect.succeed(new Map(ids.map((id) => [id, id])));
          const first = yield* connect("key", boxes[0]!, send).pipe(
            // Otherwise a fiber gives way, and so can end, only after many steps.
            Effect.provideService(Scheduler.MaxOpsBeforeYield, 1),
            Effect.forkChild({ startImmediately: true }),
          );
          yield* turns(step);
          yield* Fiber.interrupt(first);
          const second = yield* Effect.forkChild(connect("key", boxes[1]!, send));
          yield* turns(200);
          expect([step, second.pollUnsafe()]).toEqual([step, Exit.succeed(boxes[1])]);
        }
      }),
    );

    it.live("gives two callers for one machine a credential each, in as few requests", () => {
      let issued = 0;
      const relay = makeRelay((ids) =>
        Response.json({
          results: connected(ids).results.map((result) => ({
            ...result,
            connection: { ...result.connection, credential: `one-use-${++issued}` },
          })),
        }),
      );
      return Effect.gen(function* () {
        const client = yield* ManagedRelay.ManagedRelayClient;
        const trio = boxes.slice(0, 3);
        const credentials = yield* Effect.forEach(
          trio.flatMap((id) => [id, id]),
          (environmentId) =>
            client
              .connectWithSavedAccess({ accountId: "user-1", environmentId, isConfirmed: true })
              .pipe(Effect.map((result) => Option.getOrThrow(result).credential)),
          { concurrency: "unbounded" },
        );
        expect(new Set(credentials).size).toBe(6);
        expect(relay.batches).toEqual([trio, trio]);
      }).pipe(
        Effect.provide(layerManagedRelayTest(relay.fetchFn, undefined, makeStore([deviceEntry]))),
      );
    });

    it.live("keeps nothing from a connect that still waited for its batch at a sign-out", () => {
      const store = makeStore([]);
      const relay = makeRelay((ids) => Response.json(connected(ids)));
      return Effect.gen(function* () {
        const client = yield* ManagedRelay.ManagedRelayClient;
        const connecting = yield* client
          .connectEnvironment({
            clerkToken: clerkToken("user-1", "1"),
            scopes: [RelayEnvironmentConnectScope],
            environmentId: boxes[0]!,
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        expect(relay.others).toEqual([]);
        yield* client.resetTokenCache;
        yield* Fiber.join(connecting);
        expect(relay.others).toEqual(["/v1/client/dpop-token"]);
        expect(store.entries).toEqual([]);
        const saved = client.connectWithSavedAccess({
          accountId: "user-1",
          environmentId: boxes[0]!,
          isConfirmed: true,
        });
        expect((yield* saved)._tag).toBe("None");
      }).pipe(Effect.provide(layerManagedRelayTest(relay.fetchFn, undefined, store)));
    });

    it.live("enrolls each account on its own, also after a try that had no Clerk token", () => {
      const store = makeStore([]);
      const relay = makeRelay((ids) => Response.json(connected(ids)));
      return Effect.gen(function* () {
        const client = yield* ManagedRelay.ManagedRelayClient;
        const enroll = (accountId: string, signInToken = "plain", hasClerk = true) =>
          client.enrollDevice({
            accountId,
            clerkToken: Effect.succeed(
              hasClerk ? Option.some(clerkToken(accountId, "1")) : Option.none(),
            ),
            signInToken: Effect.succeedSome(signInToken),
          });
        const exchanges = () => relay.others.length;
        yield* enroll("user-1", "plain", false);
        expect(exchanges()).toBe(0);
        // The relay gives no credential for this one, so the account waits.
        yield* enroll("user-1", "unknown");
        yield* enroll("user-1");
        expect(exchanges()).toBe(1);
        yield* enroll("user-2");
        expect(exchanges()).toBe(2);
        expect(store.entries).toMatchObject([{ accountId: "user-2" }]);
        yield* client.resetTokenCache;
        // Connects ask at the same time.
        yield* Effect.all([enroll("user-1"), enroll("user-1")], { concurrency: "unbounded" });
        expect(exchanges()).toBe(3);
        expect(store.entries).toMatchObject([{ accountId: "user-1" }]);
      }).pipe(Effect.provide(layerManagedRelayTest(relay.fetchFn, undefined, store)));
    });

    it.live(
      "enrolls once, for the account the Clerk token names, and a sign-out forgets it",
      () => {
        const store = makeStore([]);
        const relay = makeRelay((ids) => Response.json(connected(ids)));
        return Effect.gen(function* () {
          const client = yield* ManagedRelay.ManagedRelayClient;
          const enroll = client.enrollDevice({
            accountId: "user-1",
            clerkToken: Effect.succeedSome(clerkToken("user-1", "1")),
            signInToken: Effect.succeedSome("plain"),
          });
          yield* enroll;
          yield* enroll;
          expect(relay.others).toEqual(["/v1/client/dpop-token"]);
          expect(store.entries).toMatchObject([
            { accessToken: "new-device-credential", scopes: [], device: { signInId: "sess_2" } },
          ]);
          const connect = client.connectWithSavedAccess({
            accountId: "user-1",
            environmentId: boxes[0]!,
            isConfirmed: true,
          });
          expect((yield* connect)._tag).toBe("Some");
          yield* client.resetTokenCache;
          expect(store.entries).toEqual([]);
          expect((yield* connect)._tag).toBe("None");
        }).pipe(Effect.provide(layerManagedRelayTest(relay.fetchFn, undefined, store)));
      },
    );
  });
});
