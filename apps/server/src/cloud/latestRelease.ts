import {
  CLI_RELEASE_REPOSITORY,
  cliReleaseIndexPageUrl,
  latestStableCliReleaseVersion,
} from "@l3tools/shared/cliRelease";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

export class LatestReleaseLookupError extends Schema.TaggedError<LatestReleaseLookupError>()(
  "LatestReleaseLookupError",
  {
    reason: Schema.String,
    /** How long GitHub asked callers to wait, from `Retry-After` or its rate-limit reset. */
    retryAfterMillis: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

const ReleaseIndex = Schema.Array(
  Schema.Struct({
    tag_name: Schema.String,
    draft: Schema.optional(Schema.Boolean),
    prerelease: Schema.optional(Schema.Boolean),
  }),
);
const decodeReleaseIndex = Schema.decodeUnknownEffect(Schema.fromJsonString(ReleaseIndex));

const RELEASE_INDEX_TIMEOUT = Duration.seconds(30);
const RELEASE_INDEX_PAGE_SIZE = 100;
const RELEASE_INDEX_MAX_PAGES = 10;

function releaseLookupRetryAfterMillis(
  headers: Readonly<Record<string, string | undefined>>,
  now: number,
): number | undefined {
  const retryAfter = headers["retry-after"]?.trim();
  if (retryAfter !== undefined && retryAfter !== "") {
    const millis = /^\d+$/.test(retryAfter)
      ? Number(retryAfter) * 1000
      : Date.parse(retryAfter) - now;
    if (Number.isFinite(millis)) return Math.max(0, millis);
  }
  const reset = Number(headers["x-ratelimit-reset"]);
  return headers["x-ratelimit-remaining"] === "0" && Number.isFinite(reset)
    ? Math.max(0, reset * 1000 - now)
    : undefined;
}

/** The newest stable L3 Code release on GitHub, or undefined when none is published. */
export const resolveLatestStableRelease = Effect.fn("cloud.latest_release.resolve")(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const releases: Array<(typeof ReleaseIndex.Type)[number]> = [];
  // GitHub orders by creation date, not version, so read the whole index before choosing.
  for (let page = 1; page <= RELEASE_INDEX_MAX_PAGES; page += 1) {
    const body = yield* httpClient
      .execute(
        HttpClientRequest.get(cliReleaseIndexPageUrl(page)).pipe(
          HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.text),
        Effect.timeout(RELEASE_INDEX_TIMEOUT),
        Effect.catch((cause) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) => {
            const retryAfterMillis =
              cause._tag === "HttpClientError" && cause.response !== undefined
                ? releaseLookupRetryAfterMillis(cause.response.headers, now)
                : undefined;
            return Effect.fail(
              new LatestReleaseLookupError({
                reason: `Could not list L3 Code releases from github.com/${CLI_RELEASE_REPOSITORY}.`,
                ...(retryAfterMillis === undefined ? {} : { retryAfterMillis }),
                cause,
              }),
            );
          }),
        ),
      );
    const pageReleases = yield* decodeReleaseIndex(body).pipe(
      Effect.mapError(
        (cause) =>
          new LatestReleaseLookupError({
            reason: "The L3 Code release index had an unexpected shape.",
            cause,
          }),
      ),
    );
    releases.push(...pageReleases);
    if (pageReleases.length < RELEASE_INDEX_PAGE_SIZE) break;
  }
  return latestStableCliReleaseVersion(releases);
});
