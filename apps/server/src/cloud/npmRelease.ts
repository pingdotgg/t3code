import {
  ServerNpmReleaseError,
  ServerNpmReleaseInput,
  type ServerNpmRelease,
} from "@t3tools/contracts";
import {
  cliReleaseIndexPageUrl,
  CLI_RELEASES_PAGE_URL,
  newestCliReleaseVersion,
  npmReleaseDatabaseMigration,
} from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import { officialNpmRegistryArgs } from "@t3tools/shared/npmRegistry";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as ProcessRunner from "../processRunner.ts";

const Version = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/));
const Manifest = Schema.Struct({ version: Version, t3code: Schema.optionalKey(Schema.Unknown) });
// npm prints a bare version string when the release has no `t3code` field.
const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Union([Manifest, Schema.Tuple([Manifest]), Version])),
);
const decodeError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ code: Schema.String }) })),
);
const decodeInput = Schema.decodeUnknownEffect(ServerNpmReleaseInput);
const decodeReleases = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        tag_name: Schema.String,
        draft: Schema.optionalKey(Schema.Boolean),
        prerelease: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
);
const decodeNightlyPointer = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ tag_name: Schema.String })),
);

const GITHUB_REQUEST_TIMEOUT = Duration.seconds(15);

function parseAtomReleaseTags(xml: string): ReadonlyArray<{ readonly tag_name: string }> | null {
  if (!/<feed(?:\s|>)/.test(xml)) return null;
  return Array.from(
    xml.matchAll(/<id>tag:github\.com,2008:Repository\/\d+\/([^<]+)<\/id>/g),
    ([, tag_name = ""]) => ({ tag_name }),
  );
}

export class NpmRelease extends Context.Service<
  NpmRelease,
  {
    readonly get: (
      input: ServerNpmReleaseInput,
    ) => Effect.Effect<ServerNpmRelease | null, ServerNpmReleaseError>;
  }
>()("t3/cloud/npmRelease") {}

function toRelease(spec: string, json: string) {
  const decoded = Option.getOrUndefined(decodeManifest(json));
  const manifest =
    typeof decoded === "string"
      ? { version: decoded }
      : decoded && ("version" in decoded ? decoded : decoded[0]);
  if (!manifest || (spec !== "latest" && spec !== "nightly" && manifest.version !== spec)) {
    return Effect.fail(
      new ServerNpmReleaseError({ reason: "npm returned invalid release metadata." }),
    );
  }
  const databaseMigration = npmReleaseDatabaseMigration(manifest);
  return Effect.succeed({
    version: manifest.version,
    ...(databaseMigration === undefined ? {} : { databaseMigration }),
  });
}

export const make = Effect.fn("NpmRelease.make")(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const http = yield* HttpClient.HttpClient;
  const environment = yield* HostProcess.Environment;
  const githubToken = environment.GH_TOKEN?.trim() || environment.GITHUB_TOKEN?.trim() || undefined;
  const lookupGitHubFallback = Effect.fn("NpmRelease.lookupGitHubFallback")(function* (
    spec: string,
  ) {
    if (spec === "latest") {
      // The public latest-release redirect does not consume GitHub's REST API quota.
      const latest = yield* http
        .head(`${CLI_RELEASES_PAGE_URL}/latest`)
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.timeout(GITHUB_REQUEST_TIMEOUT),
        );
      const prefix = `${CLI_RELEASES_PAGE_URL}/tag/v`;
      const version = latest.url.startsWith(prefix) ? latest.url.slice(prefix.length) : "";
      if (!/^\d+\.\d+\.\d+$/.test(version)) {
        return yield* new ServerNpmReleaseError({ reason: "Invalid latest release URL." });
      }
      return { version };
    }
    if (spec === "nightly") {
      // Both update-feed/nightly.json and releases.atom avoid GitHub's REST API quota.
      const pointerVersion = yield* http
        .get(`${CLI_RELEASES_PAGE_URL}/download/update-feed/nightly.json`)
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap((response) => response.text),
          Effect.flatMap(decodeNightlyPointer),
          Effect.map((pointer) => newestCliReleaseVersion([pointer], "nightly")),
          Effect.timeout(GITHUB_REQUEST_TIMEOUT),
          Effect.tapError((error) =>
            Effect.logInfo("GitHub nightly update-feed lookup failed", { tag: error._tag }),
          ),
          Effect.orElseSucceed(() => undefined),
        );
      if (pointerVersion !== undefined) return { version: pointerVersion };

      const atomXml = yield* http.get(`${CLI_RELEASES_PAGE_URL}.atom`).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.text),
        Effect.timeout(GITHUB_REQUEST_TIMEOUT),
      );
      const releases = parseAtomReleaseTags(atomXml);
      if (releases === null) {
        return yield* new ServerNpmReleaseError({ reason: "Invalid GitHub releases Atom feed." });
      }
      const version = newestCliReleaseVersion(releases, "nightly");
      return version === undefined ? null : { version };
    }
    const expectedUrl = `${CLI_RELEASES_PAGE_URL}/tag/v${spec}`;
    const releasePage = yield* http.head(expectedUrl).pipe(
      Effect.flatMap((response) =>
        response.status === 404
          ? Effect.succeed(null)
          : HttpClientResponse.filterStatusOk(response),
      ),
      Effect.timeout(GITHUB_REQUEST_TIMEOUT),
    );
    if (releasePage === null) return null;
    if (releasePage.url !== "" && releasePage.url !== expectedUrl) {
      return yield* new ServerNpmReleaseError({ reason: "Invalid release tag URL." });
    }
    return { version: spec };
  });
  const lookupGitHub = Effect.fn("NpmRelease.lookupGitHub")(function* (spec: string) {
    let rateLimited = false;
    const run = Effect.gen(function* () {
      for (let page = 1; page <= 10; page++) {
        const request = HttpClientRequest.get(cliReleaseIndexPageUrl(page)).pipe(
          HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
        );
        const authenticatedRequest =
          githubToken === undefined
            ? request
            : HttpClientRequest.setHeader(request, "Authorization", `Bearer ${githubToken}`);
        const releases = yield* http.execute(authenticatedRequest).pipe(
          Effect.flatMap((response) => {
            if (
              response.status === 403 ||
              response.status === 429 ||
              (githubToken !== undefined && response.status === 401)
            ) {
              rateLimited = response.status === 403 || response.status === 429;
              return Effect.succeed(null);
            }
            return HttpClientResponse.filterStatusOk(response).pipe(
              Effect.flatMap((response) => response.text),
              Effect.flatMap(decodeReleases),
            );
          }),
          Effect.timeout(GITHUB_REQUEST_TIMEOUT),
        );
        if (releases === null) return yield* lookupGitHubFallback(spec);
        const version =
          spec === "latest" || spec === "nightly"
            ? newestCliReleaseVersion(releases, spec === "latest" ? "stable" : "nightly")
            : releases
                .find((release) => !release.draft && release.tag_name === `v${spec}`)
                ?.tag_name.slice(1);
        if (version !== undefined) return { version };
        if (releases.length === 0) break;
      }
      return null;
    });
    return yield* run.pipe(
      Effect.tapError((error) =>
        Effect.logInfo("GitHub release lookup failed", { tag: error._tag, rateLimited }),
      ),
      Effect.mapError(
        () =>
          new ServerNpmReleaseError({
            reason: rateLimited
              ? "GitHub API rate limit exceeded and fallback release lookup failed."
              : "Could not read this fork's GitHub releases.",
          }),
      ),
    );
  });
  const githubCache = yield* Cache.make({
    capacity: 32,
    timeToLive: Duration.hours(1),
    lookup: lookupGitHub,
  });
  const lookupPublic = Effect.fn("NpmRelease.lookupPublic")(function* (spec: string) {
    const unreachable = new ServerNpmReleaseError({
      reason: "npm is not installed and the public npm registry could not be reached.",
    });
    const json = yield* Effect.gen(function* () {
      const response = yield* http.get(`https://registry.npmjs.org/t3/${spec}`);
      if (response.status === 404) return Option.none<string>();
      if (response.status < 200 || response.status >= 300) return yield* unreachable;
      return Option.some(yield* response.text);
    }).pipe(
      Effect.timeout(Duration.seconds(15)),
      Effect.mapError(() => unreachable),
    );
    return Option.isNone(json) ? null : yield* toRelease(spec, json.value);
  });
  // npm loads the whole package history per lookup, so a burst of specs must not spawn one each.
  const npmPermits = yield* Semaphore.make(2);
  const cache = yield* Cache.make({
    capacity: 32,
    timeToLive: Duration.minutes(1),
    lookup: Effect.fn("NpmRelease.lookup")(function* (spec: string) {
      // Without npm, query the same registry through the server's HTTP client.
      const npmPath = yield* resolveCommandPath("npm");
      if (npmPath === null) return yield* lookupPublic(spec);
      const output = yield* npmPermits
        .withPermits(1)(
          runner.run({
            command: npmPath,
            // Named fields keep the output small; the full package document grows with every release.
            args: [
              "view",
              "--global",
              "--json",
              `t3@${spec}`,
              "version",
              "t3code",
              ...officialNpmRegistryArgs("t3"),
            ],
            timeout: Duration.seconds(15),
            maxOutputBytes: 256 * 1024,
          }),
        )
        .pipe(
          Effect.tapError((error) =>
            Effect.logInfo("npm release lookup failed", { tag: error._tag }),
          ),
          Effect.mapError(
            () => new ServerNpmReleaseError({ reason: "npm could not complete the lookup." }),
          ),
        );
      if (output.timedOut || output.stdoutTruncated || output.stdoutInvalidUtf8) {
        return yield* new ServerNpmReleaseError({ reason: "npm returned an incomplete response." });
      }
      if (output.code !== 0) {
        const error = Option.getOrUndefined(decodeError(output.stdout));
        if (error?.error.code === "E404") return null;
        yield* Effect.logInfo("npm release lookup failed", {
          exitCode: output.code,
          npmErrorCode: error?.error.code,
        });
        return yield* new ServerNpmReleaseError({ reason: "npm could not read release metadata." });
      }
      return yield* toRelease(spec, output.stdout);
    }),
  });
  return NpmRelease.of({
    get: Effect.fn("NpmRelease.get")(function* (input) {
      const { spec, source } = yield* decodeInput(input).pipe(
        Effect.mapError(
          // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; the reason already names the invalid input
          () => new ServerNpmReleaseError({ reason: "Invalid release version or track." }),
        ),
      );
      if (source === "github") return yield* Cache.get(githubCache, spec);
      return yield* Cache.get(cache, spec);
    }),
  });
});

export const layer = Layer.effect(NpmRelease, make()).pipe(Layer.provide(ProcessRunner.layer));
