import { AuthEnvironmentMaintainScope } from "@t3tools/contracts/auth";
import { type ServerConfig, ServerNpmReleaseError } from "@t3tools/contracts/server";
import { cliReleaseChannelOf, desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg } from "gt-react";

import { isElectron } from "../env";
import type { MessageResolver } from "../i18n/messages";
import {
  resolveServerSelfUpdateCapability,
  resolveVersionMismatch,
  supportsDesktopAppUpdate,
} from "../versionSkew";

import { environmentSummaries } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { serverEnvironment } from "./server";
import { environmentSession, sessionHasScope } from "./session";

const isServerNpmReleaseError = Schema.is(ServerNpmReleaseError);

function unsupportedLookup(config: ServerConfig | null): ServerNpmReleaseError | null {
  if (config === null) {
    return new ServerNpmReleaseError({
      reason: msg("Connect to this server to check releases."),
    });
  }
  return config.environment.capabilities.npmReleaseLookup === true
    ? null
    : new ServerNpmReleaseError({
        reason: msg(
          "This server does not support registry lookups. Update it before switching tracks.",
        ),
      });
}

export function npmReleaseFailureMessage(
  cause: Cause.Cause<unknown>,
  resolve: MessageResolver = mSource,
): string {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  return isServerNpmReleaseError(error)
    ? new ServerNpmReleaseError({ reason: resolve(error.reason) }).message
    : resolve(
        msg(
          "Could not check this environment's npm registry. Check the connection and registry settings.",
        ),
      );
}

export const npmReleaseAtom = Atom.family((spec: string) =>
  Atom.make((get) => {
    const primary = get(primaryEnvironmentIdAtom);
    // With the desktop's local server turned off there is no primary, so a connected server answers.
    const candidates =
      primary === null ? get(environmentSummaries.connectedEnvironmentIdsAtom) : [primary];
    const environmentId =
      candidates.find(
        (id) => unsupportedLookup(get(serverEnvironment.configValueAtom(id))) === null,
      ) ?? candidates[0];
    if (environmentId === undefined) {
      return Effect.fail(
        new ServerNpmReleaseError({ reason: msg("Connect to a server to check releases.") }),
      );
    }
    const unsupported = unsupportedLookup(get(serverEnvironment.configValueAtom(environmentId)));
    if (unsupported !== null) return Effect.fail(unsupported);
    return get
      .result(serverEnvironment.npmRelease({ environmentId, input: { spec } }))
      .pipe(
        Effect.map((release) =>
          release === null
            ? null
            : { version: release.version, databaseMigration: release.databaseMigration },
        ),
      );
  }).pipe(Atom.withLabel(`npm-release:${spec}`)),
);

/**
 * A browser loads the app its primary server ships, so comparing the two never shows an update and
 * only the registry knows of a newer build. Null where this client cannot update that server.
 */
export const servedAppReleaseAtom = Atom.make((get) => {
  const primary = isElectron ? null : get(primaryEnvironmentIdAtom);
  if (primary === null) return null;
  const config = get(serverEnvironment.configValueAtom(primary));
  const selfUpdate = resolveServerSelfUpdateCapability(config);
  if (
    config === null ||
    selfUpdate === null ||
    (selfUpdate === "desktop-managed" && !supportsDesktopAppUpdate(config)) ||
    // A managed server can install from an update mirror that trails the registry.
    config.managedPolicy !== undefined ||
    cliReleaseChannelOf(config.environment.serverVersion) === "preview" ||
    !sessionHasScope(
      get(environmentSession.sessionStateAtom(primary)),
      AuthEnvironmentMaintainScope,
    )
  ) {
    return null;
  }
  return get(npmReleaseAtom(desktopUpdateChannelOf(config.environment.serverVersion)));
}).pipe(Atom.withLabel("served-app-release"));

/** The newer version the primary server can move to. A failed recheck keeps the one already found. */
export const servedAppUpdateAtom = Atom.make((get): string | null => {
  const release = get(servedAppReleaseAtom);
  if (release === null) return null;
  const newest = Option.getOrNull(AsyncResult.value(release))?.version;
  const config = get(serverEnvironment.configValueAtom(get(primaryEnvironmentIdAtom)));
  return newest !== undefined &&
    resolveVersionMismatch(config?.environment.serverVersion, newest) !== null
    ? newest
    : null;
}).pipe(Atom.withLabel("served-app-update"));
