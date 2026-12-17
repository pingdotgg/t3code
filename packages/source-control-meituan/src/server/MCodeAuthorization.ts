import {
  SourceControlSignInError,
  type SourceControlProviderDiscoveryItem,
  type SourceControlSignInPrompt,
} from "@t3tools/contracts";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import type { SourceControlSignIn } from "@t3tools/source-control-core/server/driver";
import {
  probeSourceControlProvider,
  type SourceControlManagedCliDiscoverySpec,
} from "@t3tools/source-control-core/server/discovery";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import { definition } from "../shared/definition.ts";
import * as MCodeCli from "./MCodeCli.ts";

const HOST = "git.sankuai.com";
const MCODE_HOST = `http://${HOST}`;
// Probing spawns code-cli twice (version + auth status) and can take several seconds on MOA refresh.
const PROBE_CACHE_TTL = Duration.minutes(30);
const PROBE_CACHE_CAPACITY = 32;
const LOGIN_FAILED =
  "Sign-in failed. MOA and browser SSO could not authenticate. Try again on the server.";
const failure = (
  detail: string,
  reason: "failed" | "cancelled" | "not-started" | "unsupported" = "failed",
) => new SourceControlSignInError({ provider: definition.kind, host: HOST, reason, detail });

export const make = Effect.gen(function* () {
  const host = yield* SourceControlHost.SourceControlHost;
  const cli = yield* Effect.serviceOption(MCodeCli.MCodeCli);
  const scope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  let current:
    | {
        prompt: SourceControlSignInPrompt;
        done: Deferred.Deferred<{ readonly account: string }, SourceControlSignInError>;
        fiber: Fiber.Fiber<boolean>;
      }
    | undefined;
  let state: NonNullable<SourceControlProviderDiscoveryItem["authorization"]> = { status: "idle" };
  let probeEpoch = 0;
  const probeCache = yield* Cache.makeWith(
    (key: string) => {
      const firstSep = key.indexOf("\0");
      const secondSep = key.indexOf("\0", firstSep + 1);
      const cwd = secondSep >= 0 ? key.slice(secondSep + 1) : key;
      return probeSourceControlProvider({
        spec: MCodeCli.discovery,
        process: {
          run: (input) =>
            host.process.run({
              ...input,
              env: { ...input.env, MCODE_HOST },
            }),
        },
        cwd,
      }).pipe(
        Effect.map((item) => ({
          ...item,
          authorization:
            item.auth.status === "authenticated" && state.status !== "pending"
              ? { status: "succeeded" as const }
              : state,
        })),
      );
    },
    {
      capacity: PROBE_CACHE_CAPACITY,
      // Cache only authenticated successes; failures, offline status and pending signs retry at once.
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value.authorization?.status === "succeeded"
          ? PROBE_CACHE_TTL
          : Duration.zero,
    },
  );
  const invalidateProbeCache = Effect.fn("MCodeAuthorization.invalidateProbeCache")(function* () {
    probeEpoch += 1;
    yield* Cache.invalidateAll(probeCache);
  });

  const begin = Effect.fn("MCodeAuthorization.begin")(function* (
    requestedMethod?: "moa" | "browser",
  ) {
    if (current && state.status === "pending") return current.prompt;
    const settings = yield* host.settings.get.pipe(Effect.mapError(() => failure(LOGIN_FAILED)));
    const clientId = settings.sourceControlHosts.meituan?.moaClientId;
    const method =
      requestedMethod ?? (typeof clientId === "string" && clientId.trim() ? "moa" : "browser");
    const loginFailed =
      method === "browser"
        ? "Browser SSO sign-in failed. Complete sign-in in the server browser, then try again."
        : LOGIN_FAILED;
    const done = yield* Deferred.make<{ readonly account: string }, SourceControlSignInError>();
    const prompt = {
      // Legacy clients only understand the MOA delivery variant for server-owned sign-in.
      delivery: requestedMethod ?? ("moa" as const),
      expiresAt: (yield* Clock.currentTimeMillis) + 360_000,
    };
    state = { status: "pending" };
    yield* invalidateProbeCache();
    const attempt = (loginMethod: "moa" | "browser") =>
      host.process
        .run({
          operation: "MCodeAuthorization.login",
          command: "code-cli",
          args: ["auth", "login", loginMethod === "browser" ? "--browser" : "--moa"],
          cwd: ".",
          env: { MCODE_HOST },
          allowNonZeroExit: true,
          timeoutMs: 150_000,
          maxOutputBytes: 16_000,
        })
        .pipe(
          Effect.mapError(() => failure(loginFailed)),
          Effect.flatMap((output) =>
            output.exitCode === 0
              ? host.process
                  .run({
                    operation: "MCodeAuthorization.verify",
                    command: "code-cli",
                    args: MCodeCli.discovery.authArgs,
                    cwd: ".",
                    env: { MCODE_HOST, MCODE_SKIP_MOA: "1" },
                    allowNonZeroExit: true,
                    timeoutMs: 20_000,
                    maxOutputBytes: 8_000,
                  })
                  .pipe(
                    Effect.map(MCodeCli.parseMCodeAuth),
                    Effect.mapError(() => failure(loginFailed)),
                    Effect.flatMap((auth) =>
                      auth.status === "authenticated" && Option.isSome(auth.account)
                        ? Effect.succeed({ account: auth.account.value })
                        : Effect.fail(failure(loginFailed)),
                    ),
                  )
              : Effect.fail(failure(loginFailed)),
          ),
        );
    const login = attempt(method).pipe(
      Effect.catch((error) => (method === "browser" ? Effect.fail(error) : attempt("browser"))),
      Effect.tap(() =>
        Effect.gen(function* () {
          state = { status: "succeeded" };
          yield* invalidateProbeCache();
          if (Option.isSome(cli)) yield* cli.value.invalidate();
        }),
      ),
      Effect.tapError((error) =>
        Effect.gen(function* () {
          state = { status: "failed", detail: error.detail };
          yield* invalidateProbeCache();
        }),
      ),
    );
    const fiber = yield* login.pipe(Deferred.into(done), Effect.forkIn(scope));
    current = { prompt, done, fiber };
    return prompt;
  });

  const signIn: SourceControlSignIn = {
    start: Effect.fn("MCodeAuthorization.start")(function* (hostname, method) {
      if (hostname !== HOST)
        return yield* failure("Meituan Code only signs in to git.sankuai.com.", "unsupported");
      return yield* lock.withPermits(1)(begin(method));
    }),
    wait: Effect.fn("MCodeAuthorization.wait")(function* (hostname) {
      if (hostname !== HOST || !current)
        return yield* failure("No Meituan Code authorization is in progress.", "not-started");
      return yield* Deferred.await(current.done);
    }),
    cancel: Effect.fn("MCodeAuthorization.cancel")(function* (hostname) {
      if (hostname !== HOST) return;
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          if (!current || state.status !== "pending") return;
          yield* Deferred.fail(current.done, failure("Authorization was cancelled.", "cancelled"));
          yield* Fiber.interrupt(current.fiber);
          state = { status: "idle" };
          yield* invalidateProbeCache();
        }),
      );
    }),
    access: () => Effect.succeed("signed-out"),
  };

  const discovery: SourceControlManagedCliDiscoverySpec = {
    ...MCodeCli.discovery,
    type: "managed-cli",
    probe: Effect.fn("MCodeAuthorization.probe")(function* (cwd) {
      const revision = Option.isSome(cli) ? yield* cli.value.cacheRevision() : 0;
      return yield* Cache.get(probeCache, `${probeEpoch}\0${revision}\0${cwd}`);
    }),
    refineUnknownRemote: () => Effect.succeed(null),
  };
  return { signIn, discovery };
});
