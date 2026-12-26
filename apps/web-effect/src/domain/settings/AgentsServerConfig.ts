import type { ServerConfig } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

/** The Agents pages could not reach the environment's RPC client or followed server config. */
export class AgentsConnectionError extends Schema.TaggedError<AgentsConnectionError>()(
  "AgentsConnectionError",
  {
    source: Schema.Literals(["rpc", "serverConfig"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Agents settings could not read the environment's ${this.source}`;
  }
}

/** The followed server config ended before it carried a value. */
export class AgentsSettingsUnavailableError extends Schema.TaggedError<AgentsSettingsUnavailableError>()(
  "AgentsSettingsUnavailableError",
  {},
) {
  override get message(): string {
    return "Could not load settings";
  }
}

/** What the Agents pages show for a connection failure: the upstream text, as before. */
export const agentsConnectionErrorText = (
  error: AgentsConnectionError | AgentsSettingsUnavailableError,
): string => {
  if (error._tag === "AgentsSettingsUnavailableError") return error.message;
  const cause = error.cause;
  if (typeof cause === "string") return cause;
  if (cause !== null && typeof cause === "object" && "message" in cause) {
    const message = cause.message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return String(cause);
};

/** The server config the Agents pages read, from the copy client-runtime already follows. */
export interface AgentsServerConfig {
  /** The latest config, without a request. */
  readonly current: Effect.Effect<
    ServerConfig,
    AgentsConnectionError | AgentsSettingsUnavailableError
  >;
  /**
   * Runs a settings save, then waits briefly for the followed config to carry it: the server
   * pushes the change separately from the reply, and the query a save invalidates reads this.
   */
  readonly saved: <E>(save: Effect.Effect<ServerSettings, E>) => Effect.Effect<void, E>;
  /**
   * Waits briefly for the followed config to carry a change a request made on the server's side,
   * such as the device hub's switch, which arrives apart from the request's reply.
   */
  readonly settled: (carries: (settings: ServerSettings) => boolean) => Effect.Effect<void>;
}

export const makeAgentsServerConfig = <E>(
  config: Stream.Stream<ServerConfig, E>,
): AgentsServerConfig => {
  const current = Stream.runHead(config).pipe(
    Effect.mapError((cause) => new AgentsConnectionError({ source: "serverConfig", cause })),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(new AgentsSettingsUnavailableError()),
        onSome: Effect.succeed,
      }),
    ),
  );
  return {
    current,
    settled: (carries) =>
      config.pipe(
        Stream.filter((next) => carries(next.settings)),
        Stream.runHead,
        Effect.timeoutOption("1 second"),
        Effect.ignore,
      ),
    saved: Effect.fn("AgentsServerConfig.saved")(function* <SaveError>(
      save: Effect.Effect<ServerSettings, SaveError>,
    ) {
      const before = yield* Effect.option(current);
      const settings = yield* save;
      yield* config.pipe(
        Stream.filter(
          (next) =>
            Option.match(before, {
              onNone: () => true,
              onSome: (previous) => next.settings !== previous.settings,
            }) || Equal.equals(next.settings, settings),
        ),
        Stream.runHead,
        Effect.timeoutOption("1 second"),
        Effect.ignore,
      );
    }),
  };
};
