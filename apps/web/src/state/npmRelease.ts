import { type ServerConfig, ServerNpmReleaseError } from "@t3tools/contracts";
import { cliReleaseChannelOf, desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Atom } from "effect/reactivity";
import { mSource, msg } from "gt-react";

import { isElectron } from "../env";
import type { MessageResolver } from "../i18n/messages";

import { environmentSummaries } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { serverEnvironment } from "./server";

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

/** Preview builds have no registry track, and a managed server can install from a mirror that
 * trails the registry. */
function servedAppReleaseSpec(
  config: Pick<ServerConfig, "environment" | "managedPolicy"> | null,
): string | null {
  return config?.environment.capabilities.serverSelfUpdate === "boot-service" &&
    config.managedPolicy === undefined &&
    cliReleaseChannelOf(config.environment.serverVersion) !== "preview"
    ? desktopUpdateChannelOf(config.environment.serverVersion)
    : null;
}

const noServedAppReleaseAtom = Atom.make(AsyncResult.initial<null>());

/**
 * A browser has no updater of its own: the self-updating service that serves this app is the app,
 * so the newest release on its track is the update on offer. Stays initial where nothing is checked.
 */
export const servedAppReleaseAtom = Atom.make((get) => {
  const primary = isElectron ? null : get(primaryEnvironmentIdAtom);
  const spec =
    primary === null ? null : servedAppReleaseSpec(get(serverEnvironment.configValueAtom(primary)));
  return get(spec === null ? noServedAppReleaseAtom : npmReleaseAtom(spec));
}).pipe(Atom.withLabel("served-app-release"));
