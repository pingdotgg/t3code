import {
  AuthStandardClientScopes,
  EnvironmentId,
  type DesktopBridge,
  type DesktopSshEnvironmentBootstrap,
  type DesktopSshEnvironmentTarget,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { afterEach, vi } from "vite-plus/test";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
} from "@t3tools/client-runtime/connection";

import {
  canRetainCachedPlatformRegistrationAfterRefreshFailure,
  canReuseCachedPlatformRegistration,
<<<<<<< HEAD
  desktopSystemResumeWakeups,
  layer,
  isRejectedBootstrapCredentialError,
||||||| 163c174803
  layer,
  isRejectedBootstrapCredentialError,
=======
>>>>>>> 48308f146c
  isRejectedSecondaryBootstrap,
  nextRejectedSecondaryBootstrap,
  prepareDesktopSshEnvironment,
  provisionDesktopSshEnvironment,
  secondaryRegistrationsToRetainAfterTopologyRead,
} from "./platform.ts";
import { APP_VERSION } from "../branding.ts";

const TARGET: DesktopSshEnvironmentTarget = {
  alias: "devbox",
  hostname: "devbox.example.test",
  username: "developer",
  port: 22,
};

const SSH_BOOTSTRAP = {
  target: TARGET,
  httpBaseUrl: "http://127.0.0.1:3201/",
  wsBaseUrl: "ws://127.0.0.1:3201/",
  pairingToken: "abandoned-token",
};

function pendingSetup() {
  let resolve!: (bootstrap: DesktopSshEnvironmentBootstrap) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<DesktopSshEnvironmentBootstrap>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("desktop system resume wakeups", () => {
  it.effect.each([
    { name: "emits one long wakeup on resume", events: 1 },
    { name: "emits one long wakeup for each back-to-back resume", events: 2 },
  ])("$name", ({ events }) =>
    Effect.gen(function* () {
      const unsubscribe = vi.fn();
      const onSystemResume = vi.fn((_listener: () => void) => unsubscribe);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const pull = yield* desktopSystemResumeWakeups({ onSystemResume }).pipe(
            Stream.rechunk(1),
            Stream.toPull,
          );
          expect(onSystemResume).toHaveBeenCalledTimes(1);
          expect(unsubscribe).not.toHaveBeenCalled();
          const resume = onSystemResume.mock.calls[0]![0];
          for (let event = 0; event < events; event += 1) resume();

          for (let event = 0; event < events; event += 1) {
            const wakeup = yield* Effect.forkScoped(pull, { startImmediately: true });
            expect(wakeup.pollUnsafe()).toEqual(Exit.succeed(["application-active-long"]));
          }
          const next = yield* Effect.forkScoped(pull, { startImmediately: true });
          expect(next.pollUnsafe()).toBeUndefined();
        }),
      );

      expect(unsubscribe).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("stays quiet until a resume and unsubscribes on interruption", () =>
    Effect.gen(function* () {
      const unsubscribe = vi.fn();
      const onSystemResume = vi.fn((_listener: () => void) => unsubscribe);
      const received = vi.fn();
      const consumer = yield* desktopSystemResumeWakeups({ onSystemResume }).pipe(
        Stream.runForEach((reason) => Effect.sync(() => received(reason))),
        Effect.forkChild({ startImmediately: true }),
      );

      expect(onSystemResume).toHaveBeenCalledTimes(1);
      expect(unsubscribe).not.toHaveBeenCalled();
      expect(received).not.toHaveBeenCalled();
      expect(consumer.pollUnsafe()).toBeUndefined();
      yield* Fiber.interrupt(consumer);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("keeps the second subscription active when the first is interrupted", () =>
    Effect.gen(function* () {
      const unsubscribeFirst = vi.fn();
      const unsubscribeSecond = vi.fn();
      const onSystemResume = vi
        .fn<NonNullable<DesktopBridge["onSystemResume"]>>()
        .mockReturnValueOnce(unsubscribeFirst)
        .mockReturnValueOnce(unsubscribeSecond);
      const wakeups = desktopSystemResumeWakeups({ onSystemResume });
      const first = yield* wakeups.pipe(
        Stream.runDrain,
        Effect.forkChild({ startImmediately: true }),
      );
      const second = yield* wakeups.pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );

      expect(onSystemResume).toHaveBeenCalledTimes(2);
      yield* Fiber.interrupt(first);
      expect(unsubscribeFirst).toHaveBeenCalledTimes(1);
      expect(unsubscribeSecond).not.toHaveBeenCalled();

      const resumeSecond = onSystemResume.mock.calls[1]![0];
      resumeSecond();
      expect(yield* Fiber.join(second)).toEqual(["application-active-long"]);
      expect(unsubscribeSecond).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("completes without wakeups when there is no desktop bridge", () =>
    desktopSystemResumeWakeups(undefined).pipe(
      Stream.runCollect,
      Effect.map((wakeups) => expect(wakeups).toEqual([])),
    ),
  );

  it.effect("completes without wakeups when the bridge has no resume event", () =>
    desktopSystemResumeWakeups({}).pipe(
      Stream.runCollect,
      Effect.map((wakeups) => expect(wakeups).toEqual([])),
    ),
  );
});

function makeBridge(
  calls: string[],
  options?: {
    readonly failDescriptor?: boolean;
    readonly savedTokenRejected?: boolean;
    readonly savedTokenPermissions?: ReadonlyArray<string>;
  },
): DesktopBridge {
  return {
    getClientPlatform: () => "linux",
    getLocalEnvironmentEnabled: () => true,
    ensureSshEnvironment: async (
      target: DesktopSshEnvironmentTarget,
      ensureOptions?: { issuePairingToken?: boolean; claimTunnel?: boolean },
    ) => {
      calls.push("ensure");
      return {
        target,
        httpBaseUrl: "http://127.0.0.1:3201/",
        wsBaseUrl: "ws://127.0.0.1:3201/",
        pairingToken: ensureOptions?.issuePairingToken === true ? "pairing-token" : null,
        ...(ensureOptions?.claimTunnel === true ? { tunnelClaim: "claim" } : {}),
      };
    },
    releaseSshTunnelClaim: async (claim: string) => {
      calls.push(`release:${claim}`);
    },
    disconnectSshEnvironment: async () => {
      calls.push("disconnect");
    },
    fetchSshSessionState: async () => {
      calls.push("session");
      return {
        authenticated: options?.savedTokenRejected !== true,
        permissions: options?.savedTokenPermissions ?? AuthStandardClientScopes,
      };
    },
    fetchSshEnvironmentDescriptor: async () => {
      calls.push("descriptor");
      if (options?.failDescriptor === true) {
        throw new Error("descriptor unavailable");
      }
      return {
        environmentId: EnvironmentId.make("environment-ssh"),
        label: "SSH environment",
        platform: {
          os: "linux",
          arch: "x64",
        },
        serverVersion: "0.0.0-test",
        capabilities: {
          repositoryIdentity: true,
        },
      };
    },
    bootstrapSshBearerSession: async () => {
      calls.push("token");
      return {
        access_token: "bearer-token",
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        token_type: "Bearer",
        expires_in: 3_600,
        scope: AuthStandardClientScopes.join(" "),
      };
    },
  } as unknown as DesktopBridge;
}

describe("desktop SSH pairing", () => {
  it.effect(
    "releases the tunnel without consuming the credential when adding a route to a different machine",
    () =>
      Effect.gen(function* () {
        const calls: string[] = [];

        const error = yield* provisionDesktopSshEnvironment(
          makeBridge(calls),
          TARGET,
          EnvironmentId.make("some-other-machine"),
          true,
        ).pipe(Effect.flip);

        expect(error).toMatchObject({ reason: "configuration" });
        expect(calls).toEqual(["ensure", "descriptor", "release:claim"]);
      }),
  );

<<<<<<< HEAD
  it.effect("tells the desktop which environment a reconnect must reach", () =>
    Effect.gen(function* () {
      const bridge = makeBridge([]);
      const ensure = vi.spyOn(bridge, "ensureSshEnvironment");

      yield* provisionDesktopSshEnvironment(
        bridge,
        TARGET,
        EnvironmentId.make("environment-ssh"),
        true,
      );

      expect(ensure).toHaveBeenCalledExactlyOnceWith(TARGET, {
        issuePairingToken: true,
        claimTunnel: true,
        expectedEnvironmentId: "environment-ssh",
      });
    }),
  );

  it.effect("does not adopt an abandoned setup that expected another environment", () =>
    Effect.gen(function* () {
      const bridge = makeBridge([]);
      const abandoned = pendingSetup();
      const ensure = vi
        .spyOn(bridge, "ensureSshEnvironment")
        .mockReturnValueOnce(abandoned.promise);
      const interrupted = yield* Effect.forkChild(
        provisionDesktopSshEnvironment(bridge, TARGET, EnvironmentId.make("environment-a")),
        { startImmediately: true },
      );
      yield* Fiber.interrupt(interrupted);

      yield* provisionDesktopSshEnvironment(bridge, TARGET, EnvironmentId.make("environment-ssh"));

      expect(ensure).toHaveBeenCalledTimes(2);
      expect(ensure).toHaveBeenLastCalledWith(TARGET, {
        issuePairingToken: true,
        expectedEnvironmentId: "environment-ssh",
      });
    }),
  );

  it.effect("releases a tunnel returned after onboarding was interrupted", () =>
    Effect.gen(function* () {
      const bridge = makeBridge([]);
      const setup = pendingSetup();
      vi.spyOn(bridge, "ensureSshEnvironment").mockReturnValueOnce(setup.promise);
      const finished = Promise.withResolvers<string>();
      vi.spyOn(bridge, "releaseSshTunnelClaim").mockImplementation(async (claim) => {
        finished.resolve(claim);
      });

      const pending = yield* Effect.forkChild(
        provisionDesktopSshEnvironment(bridge, TARGET, undefined, true),
        { startImmediately: true },
      );
      yield* Fiber.interrupt(pending);
      setup.resolve({ ...SSH_BOOTSTRAP, tunnelClaim: "late-claim" });

      expect(yield* Effect.promise(() => finished.promise)).toBe("late-claim");
    }),
  );

  it.effect.each(["fetchSshEnvironmentDescriptor", "bootstrapSshBearerSession"] as const)(
||||||| 163c174803
  it.effect("releases a tunnel returned after onboarding was interrupted", () =>
    Effect.gen(function* () {
      const bridge = makeBridge([]);
      const setup = pendingSetup();
      vi.spyOn(bridge, "ensureSshEnvironment").mockReturnValueOnce(setup.promise);
      const finished = Promise.withResolvers<string>();
      vi.spyOn(bridge, "releaseSshTunnelClaim").mockImplementation(async (claim) => {
        finished.resolve(claim);
      });

      const pending = yield* Effect.forkChild(
        provisionDesktopSshEnvironment(bridge, TARGET, undefined, true),
        { startImmediately: true },
      );
      yield* Fiber.interrupt(pending);
      setup.resolve({ ...SSH_BOOTSTRAP, tunnelClaim: "late-claim" });

      expect(yield* Effect.promise(() => finished.promise)).toBe("late-claim");
    }),
  );

  it.effect.each(["fetchSshEnvironmentDescriptor", "bootstrapSshBearerSession"] as const)(
=======
  it.effect.each(["fetchSshEnvironmentDescriptor"] as const)(
>>>>>>> 48308f146c
    "releases the tunnel when interrupted during %s",
    (operation) =>
      Effect.gen(function* () {
        const calls: string[] = [];
        const bridge = makeBridge(calls);
        const reached = Promise.withResolvers<void>();
        vi.spyOn(bridge, operation).mockImplementation(() => {
          reached.resolve();
          return new Promise<never>(() => {});
        });
        const pending = yield* Effect.forkChild(
          provisionDesktopSshEnvironment(bridge, TARGET, undefined, true),
        );
        yield* Effect.promise(() => reached.promise);
        yield* Fiber.interrupt(pending);
        expect(calls.at(-1)).toBe("release:claim");
      }),
  );

  it.effect("exchanges one setup credential after repeated interrupted provisions", () =>
    Effect.gen(function* () {
      const bridge = makeBridge([]);
      const setup = pendingSetup();
      const ensure = vi.spyOn(bridge, "ensureSshEnvironment").mockReturnValue(setup.promise);
      const exchange = vi.spyOn(bridge, "bootstrapSshBearerSession");
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const interrupted = yield* Effect.forkChild(
          provisionDesktopSshEnvironment(bridge, TARGET),
          { startImmediately: true },
        );
        yield* Fiber.interrupt(interrupted);
      }

      const retry = yield* Effect.forkChild(provisionDesktopSshEnvironment(bridge, TARGET), {
        startImmediately: true,
      });
      setup.resolve(SSH_BOOTSTRAP);
      const provisioned = yield* Fiber.join(retry);

      expect(provisioned.bearerToken).toBe("bearer-token");
      expect(ensure).toHaveBeenCalledExactlyOnceWith(TARGET, { issuePairingToken: true });
      expect(exchange).toHaveBeenCalledExactlyOnceWith(
        SSH_BOOTSTRAP.httpBaseUrl,
        "abandoned-token",
      );
    }),
  );

  it.effect("starts fresh after an abandoned setup settles in success or failure", () =>
    Effect.gen(function* () {
      for (const outcome of ["success", "failure"]) {
        const bridge = makeBridge([]);
        const setup = pendingSetup();
        const ensure = vi.spyOn(bridge, "ensureSshEnvironment").mockReturnValueOnce(setup.promise);
        const exchange = vi.spyOn(bridge, "bootstrapSshBearerSession");
        const interrupted = yield* Effect.forkChild(
          provisionDesktopSshEnvironment(bridge, TARGET),
          { startImmediately: true },
        );
        yield* Fiber.interrupt(interrupted);
        if (outcome === "success") setup.resolve(SSH_BOOTSTRAP);
        else setup.reject(new Error("remote launch failed"));
        yield* Effect.promise(() =>
          setup.promise.then(
            () => undefined,
            () => undefined,
          ),
        );

        const provisioned = yield* provisionDesktopSshEnvironment(bridge, TARGET);

        expect(provisioned.bearerToken).toBe("bearer-token");
        expect(ensure).toHaveBeenCalledTimes(2);
        expect(exchange).toHaveBeenCalledExactlyOnceWith(
          SSH_BOOTSTRAP.httpBaseUrl,
          "pairing-token",
        );
      }
    }),
  );

<<<<<<< HEAD
  it.effect("disconnect invalidates unfinished setup even before provision is interrupted", () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const bridge = makeBridge(calls);
      const setup = pendingSetup();
      const ensure = vi.spyOn(bridge, "ensureSshEnvironment").mockReturnValueOnce(setup.promise);
      const exchange = vi.spyOn(bridge, "bootstrapSshBearerSession");
      vi.stubGlobal("window", { desktopBridge: bridge });
      const ssh = yield* ClientCapabilities.SshEnvironmentGateway.pipe(Effect.provide(layer));
      const interrupted = yield* Effect.forkChild(ssh.provision(TARGET), {
        startImmediately: true,
      });
      yield* ssh.disconnect(TARGET);
      yield* Fiber.interrupt(interrupted);

      const retry = yield* Effect.forkChild(ssh.provision(TARGET), { startImmediately: true });
      setup.resolve(SSH_BOOTSTRAP);
      const provisioned = yield* Fiber.join(retry);

      expect(provisioned.bearerToken).toBe("bearer-token");
      expect(ensure).toHaveBeenCalledTimes(2);
      expect(calls).toEqual(["disconnect", "ensure", "descriptor", "token"]);
      expect(exchange).toHaveBeenCalledExactlyOnceWith(SSH_BOOTSTRAP.httpBaseUrl, "pairing-token");
    }),
  );

  it.effect("disconnect invalidates unfinished setup that expected an environment", () =>
    Effect.gen(function* () {
      const bridge = makeBridge([]);
      const expected = EnvironmentId.make("environment-ssh");
      const setup = pendingSetup();
      const ensure = vi.spyOn(bridge, "ensureSshEnvironment").mockReturnValueOnce(setup.promise);
      vi.stubGlobal("window", { desktopBridge: bridge });
      const ssh = yield* ClientCapabilities.SshEnvironmentGateway.pipe(Effect.provide(layer));
      const interrupted = yield* Effect.forkChild(ssh.provision(TARGET, expected), {
        startImmediately: true,
      });
      yield* ssh.disconnect(TARGET);
      yield* Fiber.interrupt(interrupted);

      const retry = yield* Effect.forkChild(ssh.provision(TARGET, expected), {
        startImmediately: true,
      });
      setup.resolve(SSH_BOOTSTRAP);
      yield* Fiber.join(retry);

      expect(ensure).toHaveBeenCalledTimes(2);
    }),
  );

||||||| 163c174803
  it.effect("disconnect invalidates unfinished setup even before provision is interrupted", () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const bridge = makeBridge(calls);
      const setup = pendingSetup();
      const ensure = vi.spyOn(bridge, "ensureSshEnvironment").mockReturnValueOnce(setup.promise);
      const exchange = vi.spyOn(bridge, "bootstrapSshBearerSession");
      vi.stubGlobal("window", { desktopBridge: bridge });
      const ssh = yield* ClientCapabilities.SshEnvironmentGateway.pipe(Effect.provide(layer));
      const interrupted = yield* Effect.forkChild(ssh.provision(TARGET), {
        startImmediately: true,
      });
      yield* ssh.disconnect(TARGET);
      yield* Fiber.interrupt(interrupted);

      const retry = yield* Effect.forkChild(ssh.provision(TARGET), { startImmediately: true });
      setup.resolve(SSH_BOOTSTRAP);
      const provisioned = yield* Fiber.join(retry);

      expect(provisioned.bearerToken).toBe("bearer-token");
      expect(ensure).toHaveBeenCalledTimes(2);
      expect(calls).toEqual(["disconnect", "ensure", "descriptor", "token"]);
      expect(exchange).toHaveBeenCalledExactlyOnceWith(SSH_BOOTSTRAP.httpBaseUrl, "pairing-token");
    }),
  );

=======
>>>>>>> 48308f146c
  const failPairing = (serverVersion: string, message: string) => {
    const bridge = makeBridge([]);
    const fetchDescriptor = bridge.fetchSshEnvironmentDescriptor;
    vi.spyOn(bridge, "fetchSshEnvironmentDescriptor").mockImplementation(async (url) => ({
      ...(await fetchDescriptor(url)),
      serverVersion,
    }));
    vi.spyOn(bridge, "bootstrapSshBearerSession").mockRejectedValue(new Error(message));
    return provisionDesktopSshEnvironment(bridge, TARGET).pipe(Effect.flip);
  };
  const PAIRING_500 =
    "[ssh_http:500] SSH remote API request failed during bootstrap-bearer-session.";

  it.effect("blocks with both versions when a server on another build rejects pairing", () =>
    Effect.gen(function* () {
      const error = yield* failPairing("0.0.46-nightly.20261004.2652", PAIRING_500);

      expect(error).toBeInstanceOf(ConnectionBlockedError);
      expect(error.detail).toContain("0.0.46-nightly.20261004.2652");
      expect(error.detail).toContain(APP_VERSION);
    }),
  );

  it.effect("keeps retrying pairing failures that are not a version mismatch", () =>
    Effect.gen(function* () {
      expect(yield* failPairing(APP_VERSION, PAIRING_500)).toBeInstanceOf(ConnectionTransientError);
      expect(
        yield* failPairing(
          "0.0.46-nightly.20261004.2652",
          "SSH remote API request failed during bootstrap-bearer-session.",
        ),
      ).toBeInstanceOf(ConnectionTransientError);
    }),
  );

  it.effect("reconnects with the saved token while it holds every standard scope", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const bridge = makeBridge(calls);
      const ensure = vi.spyOn(bridge, "ensureSshEnvironment");
      const prepared = yield* prepareDesktopSshEnvironment(bridge, {
        target: TARGET,
        expectedEnvironmentId: EnvironmentId.make("environment-ssh"),
        bearerToken: "saved-token",
      });

      expect(prepared.bearerToken).toBe("saved-token");
      expect(ensure).toHaveBeenCalledExactlyOnceWith(TARGET, {
        issuePairingToken: false,
        expectedEnvironmentId: "environment-ssh",
      });
      expect(calls).toEqual(["ensure", "descriptor", "session"]);
    }),
  );

  it.effect("pairs again when the host no longer accepts the saved token", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const prepared = yield* prepareDesktopSshEnvironment(
        makeBridge(calls, { savedTokenRejected: true }),
        {
          target: TARGET,
          expectedEnvironmentId: EnvironmentId.make("environment-ssh"),
          bearerToken: "saved-token",
        },
      );

      expect(prepared.bearerToken).toBe("bearer-token");
      expect(calls).toEqual(["ensure", "descriptor", "session", "ensure", "descriptor", "token"]);
    }),
  );

  it.effect("pairs again when the saved token predates a standard scope", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const prepared = yield* prepareDesktopSshEnvironment(
        makeBridge(calls, {
          savedTokenPermissions: ["orchestration:read", "orchestration:operate"],
        }),
        {
          target: TARGET,
          expectedEnvironmentId: EnvironmentId.make("environment-ssh"),
          bearerToken: "saved-token",
        },
      );

      expect(prepared.bearerToken).toBe("bearer-token");
      expect(calls).toEqual(["ensure", "descriptor", "session", "ensure", "descriptor", "token"]);
    }),
  );

  it.effect("stops before sending the saved token or pairing on a different machine", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const error = yield* prepareDesktopSshEnvironment(makeBridge(calls), {
        target: TARGET,
        expectedEnvironmentId: EnvironmentId.make("some-other-machine"),
        bearerToken: "saved-token",
      }).pipe(Effect.flip);

      expect(error).toMatchObject({ reason: "configuration" });
      expect(calls).toEqual(["ensure", "descriptor"]);
    }),
  );
});

describe("desktop-local bearer cache", () => {
  const registration = {} as never;

  it("retains only unexpired secondaries after a topology read failure", () => {
    const valid = {
      expiresAtEpochMs: 20_000,
      signature: "valid-secondary",
      registration,
      refreshAtEpochMs: 15_000,
    };
    const previous = new Map([
      ["valid-secondary", valid],
      [
        "expired-secondary",
        {
          expiresAtEpochMs: 10_000,
          signature: "expired-secondary",
          registration,
          refreshAtEpochMs: 5_000,
        },
      ],
    ]);

    expect(
      secondaryRegistrationsToRetainAfterTopologyRead(
        previous,
        { _tag: "Failure", cause: new Error("IPC unavailable") },
        10_000,
      ),
    ).toEqual(new Map([["valid-secondary", valid]]));
  });

  it("treats a successful empty topology as authoritative removal", () => {
    const previous = new Map([
      [
        "secondary",
        {
          expiresAtEpochMs: 20_000,
          signature: "secondary",
          registration,
          refreshAtEpochMs: 15_000,
        },
      ],
    ]);

    expect(
      secondaryRegistrationsToRetainAfterTopologyRead(
        previous,
        { _tag: "Success", bootstraps: [] },
        10_000,
      ),
    ).toEqual(new Map());
  });
});

describe("rejected desktop-local bootstrap tokens", () => {
  it("retries at once when the token or endpoint changes", () => {
    const rejected = nextRejectedSecondaryBootstrap(undefined, "http://a|ws://a|old-token", 0);

    expect(isRejectedSecondaryBootstrap(rejected, "http://a|ws://a|new-token", 1)).toBe(false);
    expect(isRejectedSecondaryBootstrap(rejected, "http://b|ws://b|old-token", 1)).toBe(false);
    expect(isRejectedSecondaryBootstrap(undefined, "http://a|ws://a|old-token", 1)).toBe(false);
    expect(nextRejectedSecondaryBootstrap(rejected, "http://a|ws://a|new-token", 1).delayMs).toBe(
      60_000,
    );
  });
});

describe("desktop-local bearer cache across token changes", () => {
  it("keeps a live bearer when only the bootstrap token rotates", () => {
    const cached = {
      signature: "http://a|ws://a",
      registration: {} as never,
      expiresAtEpochMs: 20_000,
      refreshAtEpochMs: 15_000,
    };

    expect(canReuseCachedPlatformRegistration(cached, "http://a|ws://a", 10_000)).toBe(true);
    expect(
      canRetainCachedPlatformRegistrationAfterRefreshFailure(cached, "http://a|ws://a", 16_000),
    ).toBe(true);
    expect(canReuseCachedPlatformRegistration(cached, "http://b|ws://b", 10_000)).toBe(false);
  });
});
