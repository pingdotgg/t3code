import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { findGitHubReleaseUpdate, usesGitHubReleaseFeed } from "./githubReleaseUpdate.ts";

const sha = "a".repeat(64);
const asset = (version: string, overrides: Record<string, unknown> = {}) => ({
  name: `TrogonAi-Code-Desktop-${version}-arm64.dmg`,
  state: "uploaded",
  size: 100,
  digest: `sha256:${sha.toUpperCase()}`,
  ...overrides,
});
const release = (version: string, overrides: Record<string, unknown> = {}) => ({
  tag_name: `trogonai-code-desktop@v${version}`,
  draft: false,
  prerelease: false,
  body: "TrogonAi Code Desktop is an unofficial fork.\n\n## 2026.1207.10 (2026-12-08)\n\n* a fix",
  published_at: "2026-12-08T20:02:52Z",
  assets: [asset(version)],
  ...overrides,
});

function find(currentVersion: string, body: unknown, status = 200) {
  const client = HttpClient.make((request) => {
    assert.equal(
      request.url,
      "https://api.github.com/repos/TrogonStack/t3code/releases?per_page=30",
    );
    return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body, { status })));
  });
  return findGitHubReleaseUpdate(currentVersion, client);
}

describe("GitHub desktop release updates", () => {
  it.effect("offers the newest complete release, pinning the DMG url and trimming the notes", () =>
    Effect.gen(function* () {
      const found = yield* find("2026.1207.9", [
        release("2026.1207.10", {
          assets: [{ ...asset("2026.1207.10"), browser_download_url: "https://example.com/x.dmg" }],
        }),
        release("2026.1207.11", { assets: [] }),
        release("2026.1207.9"),
      ]);
      assert.deepEqual(Option.getOrUndefined(found), {
        version: "2026.1207.10",
        tag: "trogonai-code-desktop@v2026.1207.10",
        downloadUrl:
          "https://github.com/TrogonStack/t3code/releases/download/trogonai-code-desktop@v2026.1207.10/TrogonAi-Code-Desktop-2026.1207.10-arm64.dmg",
        sha256: sha,
        size: 100,
        notes: "## 2026.1207.10 (2026-12-08)\n\n* a fix",
        releaseDate: "2026-12-08T20:02:52Z",
      });
      assert.isTrue(Option.isNone(yield* find("2026.1207.10", [release("2026.1207.10")])));
    }),
  );

  it.effect("skips releases that miss the asset, digest, or a valid shape", () =>
    Effect.gen(function* () {
      const skipped = [
        release("2026.1207.10", { assets: [asset("2026.1207.10", { name: "other.dmg" })] }),
        release("2026.1207.10", { assets: [asset("2026.1207.10", { state: "starter" })] }),
        release("2026.1207.10", { assets: [asset("2026.1207.10", { size: 0 })] }),
        release("2026.1207.10", { assets: [asset("2026.1207.10", { digest: null })] }),
        release("2026.1207.10", { assets: [asset("2026.1207.10", { digest: "md5:abc" })] }),
        release("2026.1207.10", { draft: true }),
        release("2026.1207.10", { prerelease: true }),
        release("2026.1207.10", { tag_name: "v2026.1207.10" }),
        release("2026.1207.10", { tag_name: "trogonai-code-desktop@v../other" }),
        { nonsense: true },
      ];
      assert.isTrue(Option.isNone(yield* find("2026.1207.0", skipped)));
      const lenient = yield* find("2026.1207.0", [
        { ...release("2026.1207.10"), body: null, published_at: null },
      ]);
      assert.deepEqual(
        Option.map(lenient, (offer) => [offer.notes, offer.releaseDate]).pipe(Option.getOrThrow),
        [undefined, undefined],
      );
    }),
  );

  it.effect("follows the pagination links to a stable release on a later page", () =>
    Effect.gen(function* () {
      const first = "https://api.github.com/repos/TrogonStack/t3code/releases?per_page=30";
      const second = "https://api.github.com/repos/TrogonStack/t3code/releases?per_page=30&page=2";
      const client = HttpClient.make((request) =>
        Effect.succeed(
          request.url === first
            ? HttpClientResponse.fromWeb(
                request,
                Response.json([release("2026.1207.11", { prerelease: true })], {
                  headers: { link: `<${second}>; rel="next", <${second}>; rel="last"` },
                }),
              )
            : HttpClientResponse.fromWeb(request, Response.json([release("2026.1207.10")])),
        ),
      );
      const found = yield* findGitHubReleaseUpdate("2026.1207.9", client);
      assert.equal(Option.getOrUndefined(found)?.version, "2026.1207.10");
    }),
  );

  it.effect("tells a missing repository apart from a failed check", () =>
    Effect.gen(function* () {
      assert.isTrue(Option.isNone(yield* find("2026.1207.0", {}, 404)));
      assert.isTrue(yield* Effect.isFailure(find("2026.1207.0", {}, 403)));
      assert.isTrue(yield* Effect.isFailure(find("2026.1207.0", { not: "a list" })));
    }),
  );

  it("uses the release feed only for unsigned packaged fork builds on Apple Silicon", () => {
    const build = {
      isFork: true,
      platform: "darwin",
      arch: "arm64",
      isPackaged: true,
      hasAppUpdateYml: false,
      hasManagedFeed: false,
    };
    assert.isTrue(usesGitHubReleaseFeed(build));
    for (const change of [
      { isFork: false },
      { platform: "linux" },
      { arch: "x64" },
      { isPackaged: false },
      { hasAppUpdateYml: true },
      { hasManagedFeed: true },
    ]) {
      assert.isFalse(usesGitHubReleaseFeed({ ...build, ...change }));
    }
  });
});
