import { awaitAtomResult, createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { forkUpdateTargetFor, isForkBuildVersion } from "@t3tools/shared/forkBuild";
import {
  CLI_RELEASES_PAGE_URL,
  cliReleaseChannelOf,
  cliReleaseIndexPageUrl,
} from "@t3tools/shared/cliRelease";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { m } from "../../i18n/messages.ts";
import { serverEnvironment } from "../../state/server.ts";
import { newerRelease, Release, releasesFromFeed } from "./environmentUpdate.logic.ts";

export class ReleaseNotFoundError extends Schema.TaggedError<ReleaseNotFoundError>()(
  "ReleaseNotFoundError",
  { channel: Schema.String },
) {
  override get message() {
    return m(msg`No ${{ channel: this.channel }} release was found.`);
  }
}

export class ForkUnreadableError extends Schema.TaggedError<ForkUnreadableError>()(
  "ForkUnreadableError",
  {},
) {
  override get message() {
    return m(msg("This machine could not read its fork's repository. Try again."));
  }
}

const get = (url: string, accept: string) =>
  HttpClient.get(url, { headers: { Accept: accept } }).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
  );

/**
 * The RN app's release lookup: public release pages first, which avoid the anonymous API quota
 * shared by devices on one network, then the API index when the feed holds no release on the channel.
 */
const findEnvironmentUpdate = Effect.fn("NitroSettings.findEnvironmentUpdate")(function* (
  currentVersion: string,
) {
  const stable = cliReleaseChannelOf(currentVersion) === "stable";
  const first = stable
    ? [
        yield* get(`${CLI_RELEASES_PAGE_URL}/latest`, "application/json").pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(Release)),
        ),
      ]
    : releasesFromFeed(
        yield* get(`${CLI_RELEASES_PAGE_URL}.atom`, "application/atom+xml").pipe(
          Effect.flatMap((response) => response.text),
        ),
      );
  let result = newerRelease(currentVersion, first);
  for (let page = 1; result === undefined; page++) {
    const releases = yield* get(cliReleaseIndexPageUrl(page), "application/vnd.github+json").pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Array(Release))),
    );
    result = newerRelease(currentVersion, releases);
    if (releases.length < 100) break;
  }
  if (result === undefined) {
    return yield* new ReleaseNotFoundError({ channel: cliReleaseChannelOf(currentVersion) });
  }
  return result;
});

interface EnvironmentUpdateCheck {
  readonly environmentId: EnvironmentId;
  readonly version: string;
}

export const checkEnvironmentUpdate = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:settings:check-environment-update",
  concurrency: {
    mode: "singleFlight",
    key: ({ environmentId, version }: EnvironmentUpdateCheck) => `${environmentId}:${version}`,
  },
  execute: ({ environmentId, version }: EnvironmentUpdateCheck, registry) => {
    // A host built from a fork follows its repository, which only the host can read.
    if (isForkBuildVersion(version)) {
      const forkStatus = serverEnvironment.forkStatus({ environmentId, input: {} });
      registry.refresh(forkStatus);
      return awaitAtomResult(registry, forkStatus).pipe(
        // No commit means the host could not read the repository, not that it is current.
        Effect.flatMap((status) =>
          status?.head === undefined
            ? Effect.fail(new ForkUnreadableError())
            : Effect.succeed(forkUpdateTargetFor(version, status.head)),
        ),
        Effect.timeout("20 seconds"),
      );
    }
    return findEnvironmentUpdate(version).pipe(Effect.timeout("20 seconds"));
  },
});
