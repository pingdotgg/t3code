import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { haloAscFromRequest, HaloAscError } from "./halo-testflight-asc.ts";

const app = "6843146054";
const group = "10c05470-96a7-4d8a-91f6-508486d3548a";
const build = {
  id: "build-6",
  build: "6",
  version: "3.0.0",
  processingState: "VALID",
  audience: "INTERNAL_ONLY",
  uploadedDate: "2026-12-05T01:00:00Z",
  distributed: false,
  uploadId: "own-upload",
};

function fakeApple(includeUpload = true) {
  let notes: string | undefined;
  let inGroup = false;
  let failures = 0;
  const writes: string[] = [];
  const request = (path: string, method: "GET" | "POST" | "PATCH" = "GET", body?: unknown) =>
    Effect.gen(function* () {
      if (method !== "GET") writes.push(`${method} ${path}`);
      if (path === `apps/${app}`)
        return {
          data: {
            id: app,
            attributes: { name: "Halo Remote Client", bundleId: "com.columbuslabs.halo" },
          },
        };
      if (path === `apps/${app}/betaGroups?limit=200`)
        return {
          data: [{ id: group, attributes: { name: "Halo Internal", isInternalGroup: true } }],
        };
      if (path.startsWith("builds?"))
        return {
          data: [
            {
              id: build.id,
              attributes: {
                version: build.build,
                processingState: build.processingState,
                buildAudienceType: build.audience,
                uploadedDate: build.uploadedDate,
              },
              relationships: {
                preReleaseVersion: { data: { id: "prerelease" } },
                ...(includeUpload ? { buildUpload: { data: { id: build.uploadId } } } : {}),
              },
            },
          ],
          included: [
            {
              id: "prerelease",
              type: "preReleaseVersions",
              attributes: { version: build.version, platform: "IOS" },
            },
          ],
        };
      if (path === `betaGroups/${group}/builds?limit=200`)
        return {
          data: inGroup ? [{ id: build.id }] : [],
          links: { next: "https://api.appstoreconnect.apple.com/v1/test-next" },
        };
      if (path === "https://api.appstoreconnect.apple.com/v1/test-next")
        return { data: [{ id: "earlier-build" }] };
      if (path === `apps/${app}/buildUploads?limit=200`)
        return {
          data: [
            {
              id: "pending",
              attributes: {
                cfBundleShortVersionString: "3.0.0",
                cfBundleVersion: "7",
                state: { state: "PROCESSING" },
                platform: "IOS",
              },
            },
          ],
        };
      if (path === `builds/${build.id}/betaBuildLocalizations?limit=200`)
        return {
          data:
            notes === undefined
              ? []
              : [{ id: "notes", attributes: { locale: "en-US", whatsNew: notes } }],
        };
      if (path === "betaBuildLocalizations" && method === "POST") {
        const payload = body as { data: { attributes: { whatsNew: string } } };
        notes = payload.data.attributes.whatsNew;
        return { data: { id: "notes" } };
      }
      if (path === `betaGroups/${group}/relationships/builds` && method === "POST") {
        if (failures > 0) {
          failures--;
          return yield* new HaloAscError({ message: "temporary error" });
        }
        inGroup = true;
        return { data: [] };
      }
      if (path === `builds/${build.id}/buildBetaDetail`)
        return { data: { id: "detail", attributes: { internalBuildState: "IN_BETA_TESTING" } } };
      return yield* new HaloAscError({ message: `Unexpected request ${path}` });
    });
  return {
    client: haloAscFromRequest(request),
    writes,
    setFailure: () => {
      failures = 1;
    },
  };
}

it.effect("lists uploaded builds and pending uploads across paginated group membership", () =>
  Effect.gen(function* () {
    const { client } = fakeApple();
    const result = yield* client.listReleases("3.0.0");
    assert.deepStrictEqual(result.builds, [build]);
    assert.deepStrictEqual(result.uploads, [
      { id: "pending", build: "7", version: "3.0.0", state: "PROCESSING" },
    ]);
    assert.deepStrictEqual((yield* client.listReleases("4.0.0")).builds, []);
  }),
);

it.effect("resumes after a group write failure without recreating notes", () =>
  Effect.gen(function* () {
    const fake = fakeApple();
    fake.setFailure();
    const first = yield* Effect.result(
      fake.client.finishBuild(build, "Review the compact conversation."),
    );
    assert.equal(first._tag, "Failure");
    const result = yield* fake.client.finishBuild(build, "Review the compact conversation.");
    assert.equal(result.internalBuildState, "IN_BETA_TESTING");
    yield* fake.client.finishBuild(build, "Review the compact conversation.");
    assert.equal(fake.writes.filter((call) => call === "POST betaBuildLocalizations").length, 1);
    assert.equal(
      fake.writes.filter((call) => call === `POST betaGroups/${group}/relationships/builds`).length,
      2,
    );
  }),
);

it.effect("rejects an unrelated build before writing", () =>
  Effect.gen(function* () {
    const fake = fakeApple();
    const result = yield* Effect.result(
      fake.client.finishBuild({ ...build, id: "other" }, "Review"),
    );
    assert.equal(result._tag, "Failure");
    assert.deepStrictEqual(fake.writes, []);
  }),
);

it.effect("rejects a different upload ID before writing notes", () =>
  Effect.gen(function* () {
    const fake = fakeApple();
    const result = yield* Effect.result(
      fake.client.finishBuild({ ...build, uploadId: "another-upload" }, "Review"),
    );
    assert.equal(result._tag, "Failure");
    assert.deepStrictEqual(fake.writes, []);
  }),
);

it.effect("rejects a missing upload ID before writing notes", () =>
  Effect.gen(function* () {
    const fake = fakeApple();
    const { uploadId: _uploadId, ...unproven } = build;
    const result = yield* Effect.result(fake.client.finishBuild(unproven, "Review"));
    assert.equal(result._tag, "Failure");
    assert.deepStrictEqual(fake.writes, []);
  }),
);

it.effect("lists older builds with no upload relation but cannot finish them without proof", () =>
  Effect.gen(function* () {
    const fake = fakeApple(false);
    const releases = yield* fake.client.listReleases("3.0.0");
    assert.isUndefined(releases.builds[0]?.uploadId);
    const result = yield* Effect.result(fake.client.finishBuild(build, "Review"));
    assert.equal(result._tag, "Failure");
    assert.deepStrictEqual(fake.writes, []);
  }),
);

it.effect(
  "tolerates unrelated builds missing preReleaseVersion and processing builds without buildAudienceType",
  () =>
    Effect.gen(function* () {
      const client = haloAscFromRequest((path) => {
        if (path === `apps/${app}`)
          return Effect.succeed({
            data: {
              id: app,
              attributes: { name: "Halo Remote Client", bundleId: "com.columbuslabs.halo" },
            },
          });
        if (path === `apps/${app}/betaGroups?limit=200`)
          return Effect.succeed({
            data: [{ id: group, attributes: { name: "Halo Internal", isInternalGroup: true } }],
          });
        if (path.startsWith("builds?"))
          return Effect.succeed({
            data: [
              {
                id: "orphan-build",
                attributes: {
                  version: "1",
                  processingState: "EXPIRED",
                  uploadedDate: "2026-01-01T00:00:00Z",
                },
                relationships: {
                  preReleaseVersion: { data: null },
                },
              },
              {
                id: "processing-build",
                attributes: {
                  version: "7",
                  processingState: "PROCESSING",
                  buildAudienceType: null,
                  uploadedDate: "2026-12-05T02:00:00Z",
                },
                relationships: {
                  preReleaseVersion: { data: { id: "prerelease" } },
                  buildUpload: { data: { id: "processing-upload" } },
                },
              },
              {
                id: build.id,
                attributes: {
                  version: build.build,
                  processingState: build.processingState,
                  buildAudienceType: build.audience,
                  uploadedDate: build.uploadedDate,
                },
                relationships: {
                  preReleaseVersion: { data: { id: "prerelease" } },
                  buildUpload: { data: { id: build.uploadId } },
                },
              },
            ],
            included: [
              {
                id: "prerelease",
                type: "preReleaseVersions",
                attributes: { version: build.version, platform: "IOS" },
              },
            ],
          });
        if (path === `betaGroups/${group}/builds?limit=200`) return Effect.succeed({ data: [] });
        if (path === `apps/${app}/buildUploads?limit=200`) return Effect.succeed({ data: [] });
        return Effect.fail(new HaloAscError({ message: `Unexpected request ${path}` }));
      });

      const result = yield* client.listReleases("3.0.0");
      assert.deepStrictEqual(result.builds, [
        {
          id: "processing-build",
          build: "7",
          version: "3.0.0",
          processingState: "PROCESSING",
          audience: "",
          uploadedDate: "2026-12-05T02:00:00Z",
          uploadId: "processing-upload",
          distributed: false,
        },
        build,
      ]);
    }),
);
