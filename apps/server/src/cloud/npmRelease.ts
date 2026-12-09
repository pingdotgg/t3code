import {
  ServerNpmReleaseError,
  ServerNpmReleaseInput,
  type ServerNpmRelease,
} from "@t3tools/contracts";
import {
  CLI_RELEASE_MANIFEST_FILE,
  CliReleaseManifest,
  type CliReleaseChannel,
  cliReleaseByVersionUrl,
  cliReleaseIndexPageUrl,
  newestCliReleaseVersion,
} from "@t3tools/shared/cliRelease";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

// Upstream T3 Code reads its npm `t3` package here. This fork publishes no npm package, so the
// service reads the fork's GitHub releases, where installs and `ca-desktop update` download from.
// The upstream names stay so merges from upstream stay small.

const RELEASE_INDEX_MAX_PAGES = 10;
const GITHUB_JSON = "application/vnd.github+json";

const GithubRelease = Schema.Struct({
  tag_name: Schema.String,
  draft: Schema.optional(Schema.Boolean),
  assets: Schema.optional(
    Schema.Array(Schema.Struct({ name: Schema.String, browser_download_url: Schema.String })),
  ),
});
type GithubRelease = typeof GithubRelease.Type;
const decodeRelease = Schema.decodeUnknownEffect(Schema.fromJsonString(GithubRelease));
const decodeReleaseIndex = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(GithubRelease)),
);
const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(CliReleaseManifest));
const decodeInput = Schema.decodeUnknownEffect(ServerNpmReleaseInput);

interface FoundRelease {
  readonly version: string;
  readonly release: GithubRelease;
}

const lookupError = (reason: string) => new ServerNpmReleaseError({ reason });
const unreachable = () => lookupError("GitHub could not be reached.");
const invalidMetadata = () => lookupError("GitHub returned invalid release metadata.");

export class NpmRelease extends Context.Service<
  NpmRelease,
  {
    readonly get: (
      input: ServerNpmReleaseInput,
    ) => Effect.Effect<ServerNpmRelease | null, ServerNpmReleaseError>;
  }
>()("ca-desktop/cloud/npmRelease") {}

export const make = Effect.fn("NpmRelease.make")(function* () {
  const http = yield* HttpClient.HttpClient;

  /** The body of a 2xx answer, or none for a 404. */
  const getText = Effect.fn("NpmRelease.getText")(function* (url: string, accept: string) {
    const response = yield* http
      .execute(HttpClientRequest.get(url).pipe(HttpClientRequest.setHeader("Accept", accept)))
      .pipe(Effect.mapError(unreachable));
    if (response.status === 404) return Option.none<string>();
    if (response.status < 200 || response.status >= 300) {
      return yield* lookupError(`GitHub answered with status ${response.status}.`);
    }
    return Option.some(yield* response.text.pipe(Effect.mapError(unreachable)));
  });

  // Nightlies can push the newest stable release past the first page.
  const findChannelRelease: (
    channel: CliReleaseChannel,
    page: number,
  ) => Effect.Effect<Option.Option<FoundRelease>, ServerNpmReleaseError> = Effect.fn(
    "NpmRelease.findChannelRelease",
  )(function* (channel: CliReleaseChannel, page: number) {
    const body = yield* getText(cliReleaseIndexPageUrl(page), GITHUB_JSON);
    if (Option.isNone(body)) {
      return yield* lookupError("GitHub has no release list for Context Agent.");
    }
    const releases = yield* decodeReleaseIndex(body.value).pipe(Effect.mapError(invalidMetadata));
    const version = newestCliReleaseVersion(releases, channel);
    const release = releases.find((candidate) => candidate.tag_name === `v${version}`);
    if (version !== undefined && release !== undefined) return Option.some({ version, release });
    if (releases.length === 0 || page >= RELEASE_INDEX_MAX_PAGES) return Option.none();
    return yield* findChannelRelease(channel, page + 1);
  });

  const findVersionRelease = Effect.fn("NpmRelease.findVersionRelease")(function* (
    version: string,
  ) {
    const body = yield* getText(cliReleaseByVersionUrl(version), GITHUB_JSON);
    if (Option.isNone(body)) return Option.none<FoundRelease>();
    const release = yield* decodeRelease(body.value).pipe(Effect.mapError(invalidMetadata));
    if (release.tag_name !== `v${version}`) return yield* invalidMetadata();
    return Option.some({ version, release });
  });

  const readDatabaseMigration = Effect.fn("NpmRelease.readDatabaseMigration")(function* ({
    version,
    release,
  }: FoundRelease) {
    const asset = release.assets?.find((candidate) => candidate.name === CLI_RELEASE_MANIFEST_FILE);
    // A release from before the manifest vouches for no database, so track switches refuse it.
    if (asset === undefined) return undefined;
    const manifest = Option.flatMap(
      yield* getText(asset.browser_download_url, "application/json"),
      decodeManifest,
    );
    if (Option.isNone(manifest) || manifest.value.version !== version) {
      return yield* lookupError(`The release manifest of ca-desktop@${version} is invalid.`);
    }
    return manifest.value.databaseMigration;
  });

  const cache = yield* Cache.make({
    capacity: 32,
    // Unauthenticated GitHub API calls allow 60 an hour per address; clients refresh every 5 minutes.
    timeToLive: Duration.minutes(5),
    lookup: Effect.fn("NpmRelease.lookup")(
      function* (spec: string) {
        const found = yield* spec === "latest" || spec === "nightly"
          ? findChannelRelease(spec === "latest" ? "stable" : "nightly", 1)
          : findVersionRelease(spec);
        if (Option.isNone(found)) return null;
        const databaseMigration = yield* readDatabaseMigration(found.value);
        return {
          version: found.value.version,
          ...(databaseMigration === undefined ? {} : { databaseMigration }),
        };
      },
      (effect) =>
        effect.pipe(
          Effect.timeoutOrElse({
            duration: Duration.seconds(15),
            orElse: () => Effect.fail(lookupError("GitHub did not answer in time.")),
          }),
          Effect.tapError((error) =>
            Effect.logInfo("GitHub release lookup failed", { reason: error.reason }),
          ),
        ),
    ),
  });
  return NpmRelease.of({
    get: Effect.fn("NpmRelease.get")(function* (input) {
      const { spec } = yield* decodeInput(input).pipe(
        Effect.mapError(() => lookupError("Invalid release version or track.")),
      );
      return yield* Cache.get(cache, spec);
    }),
  });
});

export const layer = Layer.effect(NpmRelease, make()).pipe(Layer.provide(FetchHttpClient.layer));
