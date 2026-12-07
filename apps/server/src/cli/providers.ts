import { AuthOrchestrationReadScope, type ProvidersReadout } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import { Command, Flag, GlobalFlag } from "effect/cli";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as RunningServer from "./runningServer.ts";
import {
  jsonFlag,
  printJson,
  reportThreadErrors,
  ThreadServerNotRunningError,
  ThreadServerUnreachableError,
} from "./thread.ts";

// The server answers a watch read within 25 seconds; anything slower is a server that stopped.
const READ_TIMEOUT = Duration.seconds(45);
// Short-lived CLI sessions last 2 minutes, so a watch signs in again before one expires.
const SESSION_REUSE = Duration.seconds(90);

const watchFlag = Flag.Boolean("watch").pipe(
  Flag.withDescription(
    "Keep running and print one JSON line each time an account, sign-in or limit changes.",
  ),
  Flag.withDefault(false),
);

const formatWindow = (window: {
  readonly label: string;
  readonly usedPercent: number;
  readonly resetsAt?: string | undefined;
}) =>
  `${window.label} ${Math.round(window.usedPercent)}%${window.resetsAt ? ` until ${window.resetsAt}` : ""}`;

const printText = (readout: ProvidersReadout) =>
  Effect.forEach(readout.providers, (provider) => {
    const account =
      provider.auth.email ??
      (provider.auth.emailUnavailable ? `email unknown: ${provider.auth.emailUnavailable}` : "-");
    const limits = provider.usageLimits;
    const limitText =
      limits === null
        ? "limits not reported yet"
        : limits.windows.length > 0
          ? limits.windows.map(formatWindow).join(", ")
          : limits.unavailable
            ? `limits unknown: ${limits.unavailable.message ?? limits.unavailable.reason}`
            : limits.needsUsageAccess
              ? "limits need usage access in T3 Code settings"
              : "no limits";
    return Console.log(
      `${provider.instanceId}  ${provider.driver}  ${provider.status}  ${provider.auth.status}  ${account}\n  ${limitText}`,
    );
  }).pipe(Effect.asVoid);

const runProviders = Effect.fn("cli.providers")(function* (flags: {
  readonly baseDir: Option.Option<string>;
  readonly json: boolean;
  readonly watch: boolean;
}) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: true });
  const minimumLogLevel = "Error" as const;
  return yield* Effect.gen(function* () {
    const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
    if (Option.isNone(runtimeState)) {
      return yield* new ThreadServerNotRunningError({ baseDir: config.baseDir });
    }
    const { origin } = runtimeState.value;
    const unreachable = (cause: unknown) => new ThreadServerUnreachableError({ origin, cause });
    const readWith = (client: RunningServer.ServerClient) => (after: string | undefined) =>
      client.providers
        .readout({ headers: {}, query: after === undefined ? {} : { after } })
        .pipe(Effect.timeout(READ_TIMEOUT), Effect.mapError(unreachable));

    if (!flags.watch) {
      const readout = yield* RunningServer.serverClient(origin, [AuthOrchestrationReadScope]).pipe(
        Effect.mapError(unreachable),
        Effect.flatMap((client) => readWith(client)(undefined)),
        Effect.scoped,
      );
      return yield* flags.json ? printJson(readout) : printText(readout);
    }

    let seen: string | undefined;
    // Each pass holds one session; it reads until the session nears its end, then signs in again.
    const pass = Effect.gen(function* () {
      const client = yield* RunningServer.serverClient(origin, [AuthOrchestrationReadScope]).pipe(
        Effect.mapError(unreachable),
      );
      const read = readWith(client);
      const until = (yield* Clock.currentTimeMillis) + Duration.toMillis(SESSION_REUSE);
      while ((yield* Clock.currentTimeMillis) < until) {
        const readout = yield* read(seen);
        if (readout.revision !== seen) {
          seen = readout.revision;
          yield* printJson(readout);
        }
      }
    }).pipe(Effect.scoped);
    return yield* Effect.forever(pass);
  }).pipe(
    Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
      ),
    ),
  );
});

export const providersCommand = Command.make("providers", {
  ...projectLocationFlags,
  json: jsonFlag,
  watch: watchFlag,
}).pipe(
  Command.withDescription(
    "Each provider instance's signed-in account and usage limits, read from the running server.",
  ),
  Command.withHandler((flags) => runProviders(flags).pipe(reportThreadErrors)),
);
