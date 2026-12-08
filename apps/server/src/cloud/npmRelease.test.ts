import { expect, it } from "@effect/vitest";
import { ServerNpmReleaseError } from "@t3tools/contracts";
import {
  CLI_RELEASE_MANIFEST_FILE,
  cliReleaseByVersionUrl,
  cliReleaseIndexPageUrl,
} from "@t3tools/shared/cliRelease";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import * as NpmRelease from "./npmRelease.ts";

const nightly = "0.1.5-nightly.20261030.1";
const stable = "0.1.4";
const manifestUrl = (version: string) =>
  `https://github.test/releases/download/v${version}/${CLI_RELEASE_MANIFEST_FILE}`;
const release = (version: string, withManifest = true) => ({
  tag_name: `v${version}`,
  assets: withManifest
    ? [{ name: CLI_RELEASE_MANIFEST_FILE, browser_download_url: manifestUrl(version) }]
    : [],
});
const json = (value: unknown) => () => new Response(JSON.stringify(value));
const manifests = {
  [manifestUrl(stable)]: json({ version: stable, databaseMigration: 41 }),
  [manifestUrl(nightly)]: json({ version: nightly, databaseMigration: 42 }),
};

// Unlisted URLs answer 404, as GitHub does for a missing release.
const makeService = (routes: Readonly<Record<string, () => Response | "stall">>) => {
  const urls: string[] = [];
  const client = HttpClient.make((request) => {
    urls.push(request.url);
    const response = routes[request.url]?.() ?? new Response("{}", { status: 404 });
    return response === "stall"
      ? Effect.never
      : Effect.succeed(HttpClientResponse.fromWeb(request, response));
  });
  return NpmRelease.make().pipe(
    Effect.provideService(HttpClient.HttpClient, client),
    Effect.map((service) => ({ service, urls })),
  );
};

it.effect.each([
  { spec: "latest", expected: { version: stable, databaseMigration: 41 } },
  { spec: "nightly", expected: { version: nightly, databaseMigration: 42 } },
])("reads the newest $spec release and its database migration from GitHub", (fixture) =>
  Effect.gen(function* () {
    const { service, urls } = yield* makeService({
      [cliReleaseIndexPageUrl(1)]: json([release(nightly), release(stable)]),
      ...manifests,
    });
    expect(yield* service.get({ spec: fixture.spec })).toEqual(fixture.expected);
    expect(yield* service.get({ spec: fixture.spec })).toEqual(fixture.expected);
    expect(urls).toEqual([cliReleaseIndexPageUrl(1), manifestUrl(fixture.expected.version)]);
    yield* TestClock.adjust("5 minutes");
    expect(yield* service.get({ spec: fixture.spec })).toEqual(fixture.expected);
    expect(urls).toHaveLength(4);
  }),
);

it.effect("pages past nightlies to find the newest stable release", () =>
  Effect.gen(function* () {
    const { service } = yield* makeService({
      [cliReleaseIndexPageUrl(1)]: json([release(nightly)]),
      [cliReleaseIndexPageUrl(2)]: json([release(stable)]),
      ...manifests,
    });
    expect(yield* service.get({ spec: "latest" })).toEqual({
      version: stable,
      databaseMigration: 41,
    });
  }),
);

it.effect("reads an exact version by its tag and treats a missing release as unpublished", () =>
  Effect.gen(function* () {
    const { service } = yield* makeService({
      [cliReleaseByVersionUrl(stable)]: json(release(stable, false)),
    });
    // Without a manifest the release vouches for no database migration.
    expect(yield* service.get({ spec: stable })).toEqual({ version: stable });
    expect(yield* service.get({ spec: "9.9.9" })).toBeNull();
  }),
);

it.effect.each([
  {
    name: "a refused index",
    routes: { [cliReleaseIndexPageUrl(1)]: () => new Response("{}", { status: 403 }) },
  },
  {
    name: "a manifest for another version",
    routes: {
      [cliReleaseIndexPageUrl(1)]: json([release(stable)]),
      [manifestUrl(stable)]: json({ version: "0.0.1", databaseMigration: 1 }),
    },
  },
])("reports $name as a failed lookup, not an unpublished release", ({ routes }) =>
  Effect.gen(function* () {
    const { service } = yield* makeService(routes);
    const found = yield* service.get({ spec: "latest" }).pipe(Effect.result);
    expect(Result.isFailure(found)).toBe(true);
    if (Result.isFailure(found)) expect(found.failure).toBeInstanceOf(ServerNpmReleaseError);
  }),
);

it.effect("gives up on a stalled lookup after 15 seconds", () =>
  Effect.gen(function* () {
    const { service } = yield* makeService({ [cliReleaseIndexPageUrl(1)]: () => "stall" });
    const stalled = yield* service.get({ spec: "nightly" }).pipe(Effect.result, Effect.forkChild);
    yield* TestClock.adjust("15 seconds");
    expect(Result.isFailure(yield* Fiber.join(stalled))).toBe(true);
  }),
);

it.effect("rejects invalid release specs before asking GitHub", () =>
  Effect.gen(function* () {
    const { service, urls } = yield* makeService({});
    const found = yield* service
      .get({ spec: "--registry=https://example.com" })
      .pipe(Effect.result);
    expect(Result.isFailure(found)).toBe(true);
    expect(urls).toEqual([]);
  }),
);
