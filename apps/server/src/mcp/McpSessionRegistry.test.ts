import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";

// Wall and monotonic readings that move separately.
const splitClock = (base: Clock.Clock, read: () => { wallMs: number; monotonicMs: number }) => ({
  ...base,
  currentTimeMillisUnsafe: () => read().wallMs,
  currentTimeMillis: Effect.sync(() => read().wallMs),
  currentTimeNanosUnsafe: () => BigInt(read().wallMs) * 1_000_000n,
  currentTimeNanos: Effect.sync(() => BigInt(read().wallMs) * 1_000_000n),
  monotonicTimeNanosUnsafe: () => BigInt(read().monotonicMs) * 1_000_000n,
  monotonicTimeNanos: Effect.sync(() => BigInt(read().monotonicMs) * 1_000_000n),
});

import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";

const environmentId = EnvironmentId.make("environment-1");
const makeFakeHttpServer = (hostname: string, port = 43123) =>
  HttpServer.HttpServer.of({
    address: NetAddress.inetAddressFromIpStringUnsafe(hostname, port),
    serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
  });
const fakeHttpServer = makeFakeHttpServer("127.0.0.1");
const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(environmentId),
  getDescriptor: Effect.die("unused"),
});

// Without `now`, the registry reads the Effect Clock (TestClock in these tests).
const makeRegistry = (
  now: (() => number) | undefined,
  httpServer = fakeHttpServer,
  uptime?: () => number,
) =>
  McpSessionRegistry.__testing
    .make({
      ...(now ? { now } : {}),
      ...(uptime ? { uptime } : {}),
      livenessWindowMs: 100,
    })
    .pipe(
      Effect.provideService(HttpServer.HttpServer, httpServer),
      Effect.provideService(ServerEnvironment.ServerEnvironment, fakeEnvironment),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

it.effect("stores only a token hash, resolves the bearer token, and revokes by thread", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const threadId = ThreadId.make("thread-1");
    const issued = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities: new Set(["preview"]),
    });
    expect(issued.config.endpoint).toBe("http://127.0.0.1:43123/mcp");
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    expect(token.length).toBeGreaterThan(20);

    const resolved = yield* registry.resolve(token);
    expect(resolved?.thread.threadId).toBe(threadId);
    expect(resolved?.capabilities).toEqual(
      new Set(["preview", "orchestration", "worktree", "pull-requests", "issues"]),
    );

    yield* registry.revokeThread(threadId);
    expect(yield* registry.resolve(token)).toBeUndefined();

    timestamp += 2_000;
  }),
);

it.effect("always grants pull-requests and gates browser and device access independently", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry(() => 1_000);
    const withPreview = yield* registry.issue({
      threadId: ThreadId.make("thread-preview"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities: new Set(["preview"]),
    });
    const withoutPreview = yield* registry.issue({
      threadId: ThreadId.make("thread-no-preview"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities: new Set(),
    });
    const withDevice = yield* registry.issue({
      threadId: ThreadId.make("thread-device"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities: new Set(["device"]),
    });
    const capabilitiesOf = (issued: typeof withPreview) =>
      registry
        .resolve(issued.config.authorizationHeader.replace(/^Bearer\s+/, ""))
        .pipe(Effect.map((scope) => [...(scope?.capabilities ?? [])].sort()));

    expect(yield* capabilitiesOf(withPreview)).toEqual([
      "issues",
      "orchestration",
      "preview",
      "pull-requests",
      "worktree",
    ]);
    expect(yield* capabilitiesOf(withoutPreview)).toEqual([
      "issues",
      "orchestration",
      "pull-requests",
      "worktree",
    ]);
    expect(yield* capabilitiesOf(withDevice)).toEqual([
      "device",
      "issues",
      "orchestration",
      "pull-requests",
      "worktree",
    ]);
  }),
);

// regression: #3114 use bound host for MCP endpoint
it.effect("builds MCP endpoints from the bound server host", () =>
  Effect.gen(function* () {
    const cases = [
      ["100.64.0.40", "http://100.64.0.40:43123/mcp"],
      ["0.0.0.0", "http://127.0.0.1:43123/mcp"],
      ["::", "http://127.0.0.1:43123/mcp"],
      ["::1", "http://[::1]:43123/mcp"],
      ["127.0.0.1", "http://127.0.0.1:43123/mcp"],
    ] as const;

    for (const [hostname, expectedEndpoint] of cases) {
      const registry = yield* makeRegistry(() => 1_000, makeFakeHttpServer(hostname));
      const issued = yield* registry.issue({
        threadId: ThreadId.make(`thread-${hostname}`),
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["preview"]),
      });
      expect(issued.config.endpoint).toBe(expectedEndpoint);
    }
  }),
);

it.effect("expires credentials once their session stops showing signs of life", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const issued = yield* registry.issue({
      threadId: ThreadId.make("thread-2"),
      providerInstanceId: ProviderInstanceId.make("claude"),
      capabilities: new Set(["preview"]),
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    timestamp += 101;
    expect(yield* registry.resolve(token)).toBeUndefined();
    // Once a request found it expired, clocks moving back don't bring it back; a provider turn does.
    timestamp = 1_000;
    expect(yield* registry.resolve(token)).toBeUndefined();
    yield* registry.touch(ThreadId.make("thread-2"));
    expect((yield* registry.resolve(token))?.thread.threadId).toBe("thread-2");
  }),
);

it.effect("a backward wall clock step neither extends nor revives credentials", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry(undefined);
    const issueToken = (threadId: string) =>
      registry
        .issue({
          threadId: ThreadId.make(threadId),
          providerInstanceId: ProviderInstanceId.make("codex"),
          capabilities: new Set(["preview"]),
        })
        .pipe(Effect.map((issued) => issued.config.authorizationHeader.replace(/^Bearer\s+/, "")));

    yield* TestClock.setTime(10_000);
    const extended = yield* issueToken("thread-extended");
    // setTime backwards moves wall time only; adjust moves both clocks.
    yield* TestClock.setTime(1_000);
    yield* TestClock.adjust(101);
    expect(yield* registry.resolve(extended)).toBeUndefined();

    const revived = yield* issueToken("thread-revived");
    yield* TestClock.adjust(101);
    expect(yield* registry.resolve(revived)).toBeUndefined();
    const active = yield* issueToken("thread-active");
    yield* TestClock.setTime(0);
    expect(yield* registry.resolve(revived)).toBeUndefined();
    expect((yield* registry.resolve(active))?.thread.threadId).toBe("thread-active");
  }),
);

it.effect("does not keep credentials of other threads alive", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const issued = yield* registry.issue({
      threadId: ThreadId.make("thread-4"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities: new Set(["preview"]),
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");

    timestamp += 99;
    yield* registry.touch(ThreadId.make("thread-unrelated"));
    timestamp += 2;

    expect(yield* registry.resolve(token)).toBeUndefined();
  }),
);

it.effect("only a trusted touch restores an expired token with its original scope", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const threadId = ThreadId.make("thread-idle");
    const issued = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("claude"),
      capabilities: new Set(["preview"]),
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    const scope = yield* registry.resolve(token);
    expect(scope).toBeDefined();

    timestamp += 101;
    expect(yield* registry.resolve(token)).toBeUndefined();
    const otherThreadId = ThreadId.make("thread-active");
    const other = yield* registry.issue({
      threadId: otherThreadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities: new Set(["device"]),
    });
    yield* registry.touch(otherThreadId);
    expect(
      (yield* registry.resolve(other.config.authorizationHeader.replace(/^Bearer\s+/, "")))?.thread
        .threadId,
    ).toBe(otherThreadId);
    expect(yield* registry.resolve("unknown-token")).toBeUndefined();
    expect(yield* registry.resolve(token)).toBeUndefined();

    yield* registry.touch(threadId);
    expect(yield* registry.resolve(token)).toEqual(scope);
    timestamp += 101;
    expect(yield* registry.resolve(token)).toBeUndefined();
  }),
);

it.effect.each(["provider-session", "thread", "all"] as const)(
  "never restores an expired token after %s revocation",
  (revocation) =>
    Effect.gen(function* () {
      let timestamp = 1_000;
      const registry = yield* makeRegistry(() => timestamp);
      const threadId = ThreadId.make("thread-revoked");
      const issued = yield* registry.issue({
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["preview"]),
      });
      const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");

      timestamp += 101;
      yield* {
        "provider-session": registry.revokeProviderSession(issued.config.providerSessionId),
        thread: registry.revokeThread(threadId),
        all: registry.revokeAll,
      }[revocation];
      yield* registry.touch(threadId);
      expect(yield* registry.resolve(token)).toBeUndefined();
    }),
);

it.effect("a token refreshed while the wall clock is behind survives the clock catching up", () =>
  Effect.gen(function* () {
    let wallMs = 10_000;
    let monotonicMs = 500;
    const baseClock = yield* Clock.Clock;
    const clock = splitClock(baseClock, () => ({ wallMs, monotonicMs }));
    return yield* Effect.gen(function* () {
      const registry = yield* makeRegistry(undefined);
      const threadId = ThreadId.make("thread-clock");
      const issued = yield* registry.issue({
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["preview"]),
      });
      const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
      wallMs = 1_010;
      monotonicMs = 510;
      yield* registry.touch(threadId);
      wallMs = 10_020;
      monotonicMs = 520;
      expect((yield* registry.resolve(token))?.thread.threadId).toBe(threadId);
    }).pipe(Effect.provideService(Clock.Clock, clock));
  }),
);

// Linux suspend: wall time and uptime advance, the monotonic clock pauses, and no call reads the clocks meanwhile.
it.effect("sleep still expires a token refreshed while the wall clock was behind", () =>
  Effect.gen(function* () {
    let wallMs = 1_000;
    let monotonicMs = 0;
    let uptimeMs = 0;
    const baseClock = yield* Clock.Clock;
    const clock = splitClock(baseClock, () => ({ wallMs, monotonicMs }));
    return yield* Effect.gen(function* () {
      const registry = yield* makeRegistry(undefined, fakeHttpServer, () => uptimeMs);
      const threadId = ThreadId.make("thread-suspend");
      const issued = yield* registry.issue({
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["preview"]),
      });
      const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
      wallMs = 0;
      monotonicMs = 1;
      uptimeMs = 1;
      yield* registry.touch(threadId);
      // Suspended 101 ms while the wall clock was behind; monotonic advances only 1 ms.
      wallMs = 101;
      monotonicMs = 2;
      uptimeMs = 102;
      expect(yield* registry.resolve(token)).toBeUndefined();
    }).pipe(Effect.provideService(Clock.Clock, clock));
  }),
);

it.effect(
  "sleep still expires a token refreshed while the wall clock was behind, even after correction",
  () =>
    Effect.gen(function* () {
      let wallMs = 10_000;
      let monotonicMs = 500;
      let uptimeMs = 500;
      const baseClock = yield* Clock.Clock;
      const clock = splitClock(baseClock, () => ({ wallMs, monotonicMs }));
      return yield* Effect.gen(function* () {
        const registry = yield* makeRegistry(undefined, fakeHttpServer, () => uptimeMs);
        const threadId = ThreadId.make("thread-suspend-corrected");
        const issued = yield* registry.issue({
          threadId,
          providerInstanceId: ProviderInstanceId.make("codex"),
          capabilities: new Set(["preview"]),
        });
        const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
        wallMs = 1_010;
        monotonicMs = 510;
        uptimeMs = 510;
        yield* registry.touch(threadId);
        // Sleep 150 ms while behind, then the clock is corrected by the 9_000 ms rollback.
        wallMs = 1_160 + 9_000;
        monotonicMs = 512;
        uptimeMs = 662;
        expect(yield* registry.resolve(token)).toBeUndefined();
      }).pipe(Effect.provideService(Clock.Clock, clock));
    }),
);

it.effect(
  "an MCP request that refreshes a token while the wall clock is behind survives the correction",
  () =>
    Effect.gen(function* () {
      let wallMs = 10_000;
      let monotonicMs = 500;
      let uptimeMs = 500;
      const baseClock = yield* Clock.Clock;
      const clock = splitClock(baseClock, () => ({ wallMs, monotonicMs }));
      return yield* Effect.gen(function* () {
        const registry = yield* makeRegistry(undefined, fakeHttpServer, () => uptimeMs);
        const threadId = ThreadId.make("thread-resolve-refresh");
        const issued = yield* registry.issue({
          threadId,
          providerInstanceId: ProviderInstanceId.make("codex"),
          capabilities: new Set(["preview"]),
        });
        const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
        wallMs = 1_010;
        monotonicMs = 510;
        uptimeMs = 510;
        expect((yield* registry.resolve(token))?.thread.threadId).toBe(threadId);
        wallMs = 10_020;
        monotonicMs = 520;
        uptimeMs = 520;
        expect((yield* registry.resolve(token))?.thread.threadId).toBe(threadId);
        // Real idle time past the window still expires it.
        monotonicMs = 621;
        uptimeMs = 621;
        wallMs = 10_121;
        expect(yield* registry.resolve(token)).toBeUndefined();
      }).pipe(Effect.provideService(Clock.Clock, clock));
    }),
);

it.effect("a backward wall clock step does not extend a token when uptime keeps counting", () =>
  Effect.gen(function* () {
    let wallMs = 10_000;
    let monotonicMs = 0;
    let uptimeMs = 0;
    const baseClock = yield* Clock.Clock;
    const clock = splitClock(baseClock, () => ({ wallMs, monotonicMs }));
    return yield* Effect.gen(function* () {
      const registry = yield* makeRegistry(undefined, fakeHttpServer, () => uptimeMs);
      const issued = yield* registry.issue({
        threadId: ThreadId.make("thread-backward-uptime"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["preview"]),
      });
      const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
      wallMs = 1_000;
      monotonicMs = 101;
      uptimeMs = 101;
      expect(yield* registry.resolve(token)).toBeUndefined();
    }).pipe(Effect.provideService(Clock.Clock, clock));
  }),
);
