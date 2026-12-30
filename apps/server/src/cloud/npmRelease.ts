import {
  ServerNpmReleaseError,
  ServerNpmReleaseInput,
  type ServerNpmRelease,
} from "@t3tools/contracts/server";
import { CLI_RELEASE_MANIFEST_FILE, CLI_RELEASES_PAGE_URL } from "@t3tools/shared/cliRelease";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";

const Manifest = Schema.Struct({
  version: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)),
  databaseMigration: Schema.Int,
});
const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(Manifest));
const decodeInput = Schema.decodeUnknownEffect(ServerNpmReleaseInput);

/** Looks releases up on GitHub. The name and RPC predate the fork, which publishes nothing to npm. */
export class NpmRelease extends Context.Service<
  NpmRelease,
  {
    readonly get: (
      input: ServerNpmReleaseInput,
    ) => Effect.Effect<ServerNpmRelease | null, ServerNpmReleaseError>;
  }
>()("t3/cloud/npmRelease") {}

export const make = Effect.fn("NpmRelease.make")(function* () {
  const http = HttpClient.followRedirects(yield* HttpClient.HttpClient, 5);
  const cache = yield* Cache.makeWith(
    Effect.fn("NpmRelease.lookup")(function* (spec: string) {
      // GitHub's `latest` is always the newest stable release, and this fork cuts no nightlies.
      if (spec === "nightly") return null;
      const release = spec === "latest" ? "latest/download" : `download/v${spec}`;
      const unreachable = new ServerNpmReleaseError({ reason: "GitHub could not be reached." });
      const json = yield* Effect.gen(function* () {
        const response = yield* http.get(
          `${CLI_RELEASES_PAGE_URL}/${release}/${CLI_RELEASE_MANIFEST_FILE}`,
        );
        if (response.status === 404) return null;
        if (response.status < 200 || response.status >= 300) return yield* unreachable;
        return yield* response.text;
      }).pipe(
        Effect.timeout(Duration.seconds(15)),
        Effect.mapError(() => unreachable),
      );
      if (json === null) return null;
      const manifest = Option.getOrUndefined(decodeManifest(json));
      if (manifest === undefined || (spec !== "latest" && manifest.version !== spec)) {
        return yield* new ServerNpmReleaseError({ reason: "The release details were invalid." });
      }
      return manifest;
    }),
    {
      capacity: 32,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(1) : Duration.zero),
    },
  );
  return NpmRelease.of({
    get: Effect.fn("NpmRelease.get")(function* (input) {
      const { spec } = yield* decodeInput(input).pipe(
        Effect.mapError(
          // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; the reason already names the invalid input
          () => new ServerNpmReleaseError({ reason: "Invalid release version or track." }),
        ),
      );
      return yield* Cache.get(cache, spec);
    }),
  });
});

export const layer = Layer.effect(NpmRelease, make());
