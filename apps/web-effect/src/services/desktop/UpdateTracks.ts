import { type DesktopUpdateChannel } from "@t3tools/contracts/ipc";
import { ServerNpmReleaseError } from "@t3tools/contracts/server";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import * as Environments from "../Environments.ts";
import * as ServerConfig from "../ServerConfig.ts";
import * as T3Rpc from "../T3Rpc.ts";
import type { ChannelSwitchRelease, HostedServer } from "../../domain/updates/trackSwitch.ts";

/** Why the newest release on a track could not be looked up; `reason` is already worded. */
export class TrackReleaseError extends Schema.TaggedError<TrackReleaseError>()(
  "TrackReleaseError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

const isServerNpmReleaseError = Schema.is(ServerNpmReleaseError);
const CONFIG_WAIT = Duration.seconds(5);

/**
 * What a track switch checks before it moves this app: the newest release on the track, as the
 * primary server's npm registry reports it, and the database of each server this app hosts.
 */
export class UpdateTracks extends Context.Service<
  UpdateTracks,
  {
    /** Null when the registry has no release on the track. */
    readonly latestRelease: (
      channel: DesktopUpdateChannel,
      m: M,
    ) => Effect.Effect<ChannelSwitchRelease | null, TrackReleaseError>;
    /** The servers this app runs; only the primary is known here. */
    readonly hostedServers: Effect.Effect<ReadonlyArray<HostedServer>>;
  }
>()("@t3tools/web-effect/services/desktop/UpdateTracks") {}

const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const environments = yield* Environments.Environments;
  const currentConfig = serverConfig.config.pipe(
    Stream.runHead,
    Effect.timeoutOption(CONFIG_WAIT),
    Effect.map(Option.flatten),
    Effect.map(Option.getOrNull),
  );

  return UpdateTracks.of({
    latestRelease: Effect.fn("UpdateTracks.latestRelease")(function* (channel, m) {
      const config = yield* currentConfig;
      if (config === null) {
        return yield* new TrackReleaseError({
          reason: m(msg("Connect to this server to check releases.")),
        });
      }
      if (config.environment.capabilities.npmReleaseLookup !== true) {
        return yield* new TrackReleaseError({
          reason: m(
            msg(
              "This server does not support registry lookups. Update it before switching tracks.",
            ),
          ),
        });
      }
      const failed = (cause: unknown) =>
        new TrackReleaseError({
          reason: isServerNpmReleaseError(cause)
            ? cause.message
            : m(
                msg(
                  "Could not check this environment's npm registry. Check the connection and registry settings.",
                ),
              ),
        });
      const client = yield* rpc.client.pipe(Effect.mapError(failed));
      // npm dist-tags match the desktop channel names.
      const release = yield* client[WS_METHODS.serverGetNpmRelease]({ spec: channel }).pipe(
        Effect.mapError(failed),
      );
      return release === null
        ? null
        : { channel, version: release.version, databaseMigration: release.databaseMigration };
    }),
    hostedServers: Effect.gen(function* () {
      const entries = yield* environments.entries.pipe(
        Stream.runHead,
        Effect.map(Option.getOrElse((): ReadonlyArray<Environments.EnvironmentEntry> => [])),
      );
      const primary = entries.find((entry) => entry.primary);
      if (primary === undefined) return [];
      const connected = primary.phase === "connected";
      // A cached config can outlive its connection, so only a connected server's head counts.
      const config = connected ? yield* currentConfig : null;
      return [{ connected, databaseMigration: config?.environment.databaseMigration }];
    }),
  });
});

export const layer = Layer.effect(UpdateTracks, make);

/** For tests: a fixed release and hosted servers. */
export const layerFor = (input: {
  readonly release: (channel: DesktopUpdateChannel) => ChannelSwitchRelease | null;
  readonly hosted: ReadonlyArray<HostedServer>;
}) =>
  Layer.succeed(
    UpdateTracks,
    UpdateTracks.of({
      latestRelease: Effect.fn("UpdateTracks.latestRelease")(function* (channel) {
        return yield* Effect.succeed(input.release(channel));
      }),
      hostedServers: Effect.succeed(input.hosted),
    }),
  );

/** Browsers and tests without a registry: every lookup fails. */
export const layerUnavailable = Layer.succeed(
  UpdateTracks,
  UpdateTracks.of({
    latestRelease: Effect.fn("UpdateTracks.latestRelease")(function* (_channel, m) {
      return yield* new TrackReleaseError({
        reason: m(msg("Connect to a server to check releases.")),
      });
    }),
    hostedServers: Effect.succeed([]),
  }),
);
