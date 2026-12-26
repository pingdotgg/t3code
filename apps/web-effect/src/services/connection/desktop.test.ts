import type { DesktopSshEnvironmentBootstrap } from "@t3tools/contracts/ipc";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import { makePrimaryEnvironmentAuth, makeSshEnvironmentGateway } from "./desktop.ts";

const target = { alias: "box", hostname: "box.local", username: null, port: null };

/** A promise the test settles by hand, as an IPC reply. */
const manual = <A>() => {
  let resolve!: (value: A) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<A>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const bootstrap = (tunnelClaim: string): DesktopSshEnvironmentBootstrap => ({
  target,
  httpBaseUrl: "http://127.0.0.1:4000",
  wsBaseUrl: "ws://127.0.0.1:4000",
  pairingToken: "pair",
  tunnelClaim,
});

const fakeSshBridge = () => {
  const setups: Array<ReturnType<typeof manual<DesktopSshEnvironmentBootstrap>>> = [];
  const released: Array<string> = [];
  return {
    setups,
    released,
    bridge: {
      ensureSshEnvironment: () => {
        const setup = manual<DesktopSshEnvironmentBootstrap>();
        setups.push(setup);
        return setup.promise;
      },
      releaseSshTunnelClaim: async (claim: string) => {
        released.push(claim);
      },
      disconnectSshEnvironment: async () => {},
      fetchSshEnvironmentDescriptor: () => Promise.reject(new Error("unreachable")),
      bootstrapSshBearerSession: () => Promise.reject(new Error("unreachable")),
      fetchSshSessionState: () => Promise.reject(new Error("unreachable")),
    },
  };
};

it.effect("an SSH setup nobody waits for any more gives back its tunnel claim", () =>
  Effect.gen(function* () {
    const fake = fakeSshBridge();
    const gateway = yield* makeSshEnvironmentGateway(fake.bridge);
    const waiter = yield* gateway.provision(target, undefined).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    yield* Fiber.interrupt(waiter);
    fake.setups[0]!.resolve(bootstrap("claim-1"));
    yield* Effect.promise(() => fake.setups[0]!.promise);
    yield* Effect.yieldNow;
    assert.deepStrictEqual(fake.released, ["claim-1"]);
  }).pipe(Effect.scoped),
);

it.effect("a retry adopts the interrupted setup instead of starting another", () =>
  Effect.gen(function* () {
    const fake = fakeSshBridge();
    const gateway = yield* makeSshEnvironmentGateway(fake.bridge);
    const first = yield* gateway.provision(target, undefined).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    yield* Fiber.interrupt(first);
    const retry = yield* gateway.provision(target, undefined).pipe(Effect.flip, Effect.forkChild);
    yield* Effect.yieldNow;
    assert.strictEqual(fake.setups.length, 1);
    fake.setups[0]!.resolve(bootstrap("claim-2"));
    // The adopted setup goes on to identify the host, which fails here: its claim is given back
    // once, by the retry.
    yield* Fiber.join(retry);
    yield* Effect.yieldNow;
    assert.deepStrictEqual(fake.released, ["claim-2"]);
  }).pipe(Effect.scoped),
);

it.effect("the desktop bearer is fetched once, and again after a failed fetch", () =>
  Effect.gen(function* () {
    let calls = 0;
    const replies = [manual<string>(), manual<string>()];
    const auth = yield* makePrimaryEnvironmentAuth({
      getLocalEnvironmentBearerToken: () => replies[calls++]!.promise,
    });
    const failed = yield* auth.bearerToken.pipe(Effect.flip, Effect.forkChild);
    yield* Effect.yieldNow;
    replies[0]!.reject(new Error("not ready"));
    yield* Fiber.join(failed);

    const both = yield* Effect.all([auth.bearerToken, auth.bearerToken], {
      concurrency: "unbounded",
    }).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    replies[1]!.resolve("token");
    const tokens = yield* Fiber.join(both);
    assert.deepStrictEqual(tokens.map(Option.getOrNull), ["token", "token"]);
    assert.deepStrictEqual(Option.getOrNull(yield* auth.bearerToken), "token");
    assert.strictEqual(calls, 2);
  }),
);
