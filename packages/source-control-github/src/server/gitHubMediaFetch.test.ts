import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { definition } from "../shared/definition.ts";
import * as GitHubAppAccess from "./GitHubAppAccess.ts";
import * as GitHubMediaFetch from "./gitHubMediaFetch.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";

const PR_REPOSITORY = "enterprise/private";
const LFS_POINTER = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 2048\n`;

const SIGNED_IN = {
  token: Redacted.make("signed-in"),
  source: "gh" as const,
  fingerprint: "fingerprint",
};

const makeRestCredentialLayer = (
  credential: GitHubRest.GitHubRest["Service"]["credential"],
  overrides: Partial<GitHubRest.GitHubRest["Service"]> = {},
  appAccessOverrides: Partial<GitHubAppAccess.GitHubAppAccess["Service"]> = {},
) =>
  Layer.mergeAll(
    Layer.mock(GitHubRest.GitHubRest)({
      credential,
      withRepositoryAccount: (_input, effect) => effect,
      ...overrides,
    }),
    Layer.mock(GitHubAppAccess.GitHubAppAccess)({
      credentialFor: (host, repository) => credential(host, { repository }),
      ...appAccessOverrides,
    }),
  );

/** An SSO organization: the upload URL answers with a sign-in page, a rendered signed URL with bytes. */
const makeSsoFixture = (uploadUrl: string) => {
  const state = { account: "account-a", expired: new Set<string>() };
  const rendered: Array<GitHubRest.GitHubRestInput> = [];
  const signedUrls: Array<string> = [];
  const requests: Array<{ url: string; authorization?: string; range?: string }> = [];
  /** The repositories credential lookups and renders were scoped to. */
  const credentialScopes: Array<string | null | undefined> = [];
  const renderScopes: Array<string | null> = [];
  const credential: GitHubRest.GitHubRest["Service"]["credential"] = (_host, options) =>
    Effect.sync(() => {
      credentialScopes.push(options?.repository);
      return {
        token: Redacted.make(state.account),
        fingerprint: state.account,
        source: "gh" as const,
      };
    });
  const layer = Layer.mergeAll(
    makeRestCredentialLayer(credential, {
      withRepositoryAccount: (input, effect) =>
        Effect.sync(() => renderScopes.push(input.repository)).pipe(Effect.andThen(effect)),
      rest: (input) =>
        Effect.sync(() => {
          rendered.push(input);
          const signed = `https://private-user-images.githubusercontent.com/1/upload.mp4?jwt=${state.account}-${rendered.length}&x=1`;
          const inRepository =
            (input.body as { readonly context?: string } | undefined)?.context === PR_REPOSITORY;
          if (inRepository) signedUrls.push(signed);
          return {
            status: 200,
            headers: {},
            body: `<p><img src="${inRepository ? signed.replaceAll("&", "&amp;") : uploadUrl}" alt=""></p>`,
            truncated: false,
            invalidUtf8: false,
          };
        }),
    }),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          requests.push({
            url: request.url,
            ...(request.headers.authorization
              ? { authorization: request.headers.authorization }
              : {}),
            ...(request.headers.range ? { range: request.headers.range } : {}),
          });
          if (request.url === uploadUrl) {
            return HttpClientResponse.fromWeb(
              request,
              new Response("<html>Sign in with SSO</html>", {
                headers: { "content-type": "text/html; charset=utf-8" },
              }),
            );
          }
          expect(signedUrls).toContain(request.url);
          const status = state.expired.has(request.url) ? 403 : request.headers.range ? 206 : 200;
          return HttpClientResponse.fromWeb(
            request,
            new Response(null, { status, headers: { "content-type": "video/mp4" } }),
          );
        }),
      ),
    ),
  );
  return { layer, state, rendered, signedUrls, requests, credentialScopes, renderScopes };
};

const contentsOk = (body: string, truncated = false) =>
  Effect.succeed({ status: 200, headers: {}, body, truncated, invalidUtf8: false });

interface LfsFixtureOptions {
  readonly onRest: (
    input: GitHubRest.GitHubRestInput,
    pinned: Effect.Success<typeof GitHubRequestPolicy.PinnedGitHubCredential>,
  ) => Effect.Effect<
    GitHubRest.GitHubRestResponse,
    GitHubRequestPolicy.GitHubApiNotFoundError | GitHubRequestPolicy.GitHubApiResponseError
  >;
  readonly onHttp: (request: {
    readonly url: URL;
    readonly authorization?: string;
    readonly range?: string;
  }) => Response;
}

const makeLfsFixture = (options: LfsFixtureOptions) => {
  const state: {
    account: string;
    source: "gh" | "app";
    personal: string | null;
    signedOut: boolean;
  } = { account: "fp-a", source: "gh", personal: null, signedOut: false };
  const restScopes: Array<string | null> = [];
  const restCalls: Array<GitHubRest.GitHubRestInput> = [];
  const httpRequests: Array<{ url: string; authorization?: string; range?: string }> = [];

  const layer = Layer.mergeAll(
    makeRestCredentialLayer(
      (host, opts) => {
        const fingerprint = opts?.personal ? state.personal : state.account;
        if (state.signedOut || fingerprint === null) {
          return Effect.fail(
            new GitHubRequestPolicy.GitHubApiAuthenticationError({
              host,
              operation: "credential",
            }),
          );
        }
        return Effect.succeed({
          token: Redacted.make(fingerprint),
          fingerprint,
          source: opts?.personal ? ("gh" as const) : state.source,
        });
      },
      {
        withRepositoryAccount: (input, effect) =>
          Effect.sync(() => restScopes.push(input.repository)).pipe(Effect.andThen(effect)),
        rest: (input) =>
          Effect.gen(function* () {
            restCalls.push(input);
            const pinned = yield* GitHubRequestPolicy.PinnedGitHubCredential;
            return yield* options.onRest(input, pinned);
          }),
      },
    ),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          const { authorization, range } = request.headers;
          const seen = {
            url: request.url,
            ...(authorization ? { authorization } : {}),
            ...(range ? { range } : {}),
          };
          httpRequests.push(seen);
          return HttpClientResponse.fromWeb(
            request,
            options.onHttp({ ...seen, url: new URL(request.url) }),
          );
        }),
      ),
    ),
  );
  return { layer, state, restScopes, restCalls, httpRequests };
};

describe("GitHubMediaFetch", () => {
  it.effect(
    "loads Enterprise files and uploads without a raw subdomain or credentials on signed storage",
    () => {
      const host = "ghe.example.com";
      const origin = `https://${host}`;
      const sha = "0123456789abcdef0123456789abcdef01234567";
      const upload = `${origin}/user-attachments/assets/abc-123`;
      const signed = `${origin}/storage/abc-123?token=signed`;
      const contents = `${origin}/api/v3/repos/owner/repo/contents`;
      const publicHostImage = "https://raw.githubusercontent.com/owner/repo/main/demo.gif";
      const requests: Array<[string, string | undefined]> = [];
      const client = HttpClient.make((request) => {
        const { url, headers } = request;
        requests.push([url, headers.authorization]);
        // GHES 3.21.4 redirects an upload to same-host storage and rejects the token there.
        if (url === upload) {
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.redirect(signed)));
        }
        if (url.startsWith(contents)) expect(headers.accept).toBe("application/vnd.github.raw");
        const found =
          url === signed ||
          url === publicHostImage ||
          url === `${contents}/docs/demo.gif?ref=${sha}` ||
          url === `${contents}/docs/demo.gif?ref=test%2Fpr-images`;
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(null, {
              status: found ? 200 : 404,
              headers: { "content-type": "image/gif" },
            }),
          ),
        );
      });
      return Effect.gen(function* () {
        const fetchMedia = yield* GitHubMediaFetch.make;
        for (const url of [
          publicHostImage,
          upload,
          `${origin}/owner/repo/blob/${sha}/docs/demo.gif?raw=true`,
          `${origin}/owner/repo/blob/test/pr-images/docs/demo.gif`,
        ]) {
          const media = definition.mediaUrl(new URL(url), host);
          expect(media, url).not.toBeNull();
          const response = yield* fetchMedia({
            url: media!.fetchUrl,
            host,
            headers: {},
            repository: PR_REPOSITORY,
          });
          expect(response?.status, url).toBe(200);
        }
        expect(requests).toEqual([
          [publicHostImage, "Bearer github.com"],
          [upload, `Bearer ${PR_REPOSITORY}`],
          [signed, undefined],
          [`${contents}/docs/demo.gif?ref=${sha}`, "Bearer owner/repo"],
          [`${contents}/pr-images/docs/demo.gif?ref=test`, "Bearer owner/repo"],
          [`${contents}/docs/demo.gif?ref=test%2Fpr-images`, "Bearer owner/repo"],
        ]);
      }).pipe(
        Effect.provide(
          makeRestCredentialLayer((accountHost, options) =>
            Effect.succeed({
              token: Redacted.make(
                accountHost === host ? (options?.repository ?? "default") : accountHost,
              ),
              source: "gh" as const,
              fingerprint: accountHost,
            }),
          ),
        ),
        Effect.provideService(HttpClient.HttpClient, client),
      );
    },
  );

  it.effect("fetches nothing for an Enterprise host the user has not signed in to", () => {
    const requests: Array<string> = [];
    return Effect.gen(function* () {
      const fetchMedia = yield* GitHubMediaFetch.make;
      const response = yield* fetchMedia({
        url: "https://raw.unknown.example/owner/repo/main/a.png",
        headers: {},
        host: "unknown.example",
      });
      expect(response).toBeNull();
      expect(requests).toEqual([]);
    }).pipe(
      Effect.provide(
        makeRestCredentialLayer((host) =>
          Effect.fail(
            new GitHubRequestPolicy.GitHubApiAuthenticationError({ host, operation: "credential" }),
          ),
        ),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          requests.push(request.url);
          return Effect.die("unexpected request");
        }),
      ),
    );
  });

  it.effect("loads private media immediately after login with the GitHub credential", () => {
    let lookups = 0;
    const authorizations: Array<string | undefined> = [];
    return Effect.gen(function* () {
      const fetchMedia = yield* GitHubMediaFetch.make;
      const request = {
        url: "https://raw.githubusercontent.com/owner/repo/main/shot.png",
        headers: {},
      };
      expect((yield* fetchMedia(request))?.status).toBe(404);
      expect((yield* fetchMedia(request))?.status).toBe(200);
      expect((yield* fetchMedia(request))?.status).toBe(200);
      expect(lookups).toBe(3);
      expect(authorizations).toEqual([undefined, "Bearer signed-in", "Bearer signed-in"]);
    }).pipe(
      Effect.provide(
        makeRestCredentialLayer((host) =>
          ++lookups === 1
            ? Effect.fail(
                new GitHubRequestPolicy.GitHubApiAuthenticationError({
                  host,
                  operation: "credential",
                }),
              )
            : Effect.succeed(SIGNED_IN),
        ),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          authorizations.push(request.headers.authorization);
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(null, {
                status: request.headers.authorization ? 200 : 404,
                headers: { "content-type": "image/png" },
              }),
            ),
          );
        }),
      ),
    );
  });

  it.effect("keeps the credential off the object store a redirect hands the media to", () => {
    const authorizations: Array<[string, string | undefined]> = [];
    return Effect.gen(function* () {
      const fetchMedia = yield* GitHubMediaFetch.make;
      const response = yield* fetchMedia({
        url: "https://github.com/user-attachments/assets/1a1842fb",
        headers: { range: "bytes=0-1" },
      });
      expect(response?.status).toBe(200);
      expect(authorizations).toEqual([
        ["github.com", "Bearer signed-in"],
        ["objects.example.com", undefined],
      ]);
    }).pipe(
      Effect.provide(makeRestCredentialLayer(() => Effect.succeed(SIGNED_IN))),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          const url = new URL(request.url);
          authorizations.push([url.hostname, request.headers.authorization]);
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              url.hostname === "github.com"
                ? new Response(null, {
                    status: 302,
                    headers: { location: "https://objects.example.com/signed" },
                  })
                : new Response(null, { status: 200 }),
            ),
          );
        }),
      ),
    );
  });

  it.effect(
    "renders SSO uploads in the PR repository and reuses the signed URL for a range",
    () => {
      const url = "https://github.com/user-attachments/assets/explicit-pr-context";
      const fixture = makeSsoFixture(url);
      return Effect.gen(function* () {
        const fetchMedia = yield* GitHubMediaFetch.make;
        const request = { url, headers: {}, repository: PR_REPOSITORY };
        expect((yield* fetchMedia(request))?.status).toBe(200);
        expect((yield* fetchMedia({ ...request, headers: { range: "bytes=2-5" } }))?.status).toBe(
          206,
        );
        expect(fixture.rendered).toHaveLength(1);
        expect(fixture.rendered[0]).toMatchObject({
          host: "github.com",
          method: "POST",
          path: "markdown",
          accept: "text/html",
          body: { text: `![](${url})`, mode: "gfm", context: PR_REPOSITORY },
        });
        expect(fixture.requests).toEqual([
          { url, authorization: "Bearer account-a" },
          { url: fixture.signedUrls[0] },
          { url: fixture.signedUrls[0], range: "bytes=2-5" },
        ]);
        // Every credential lookup and the render run as the pull request repository's account.
        expect(new Set(fixture.credentialScopes)).toEqual(new Set([PR_REPOSITORY]));
        expect(fixture.renderScopes).toEqual([PR_REPOSITORY]);
      }).pipe(Effect.provide(fixture.layer));
    },
  );

  it.effect("renders a fresh signed URL after an account switch, early expiry, or its TTL", () => {
    const url = "https://github.com/user-attachments/assets/cache-lifecycle";
    const fixture = makeSsoFixture(url);
    const request = { url, headers: {}, repository: PR_REPOSITORY };
    return Effect.gen(function* () {
      const fetchMedia = yield* GitHubMediaFetch.make;
      yield* fetchMedia(request);
      fixture.state.account = "account-b";
      yield* fetchMedia(request);
      expect(fixture.rendered).toHaveLength(2);

      fixture.state.expired.add(fixture.signedUrls.at(-1)!);
      expect((yield* fetchMedia(request))?.status).toBe(200);
      expect(fixture.rendered).toHaveLength(3);

      yield* TestClock.adjust("6 minutes");
      yield* fetchMedia(request);
      expect(fixture.rendered).toHaveLength(4);
      expect(fixture.requests.at(-1)?.url).toBe(fixture.signedUrls.at(-1));
    }).pipe(Effect.provide(fixture.layer));
  });

  describe("release downloads", () => {
    const url = "https://github.com/owner/private/releases/download/v1%2Btest/shot%20%231%25.png";
    const credential = {
      token: Redacted.make("release-test-token"),
      source: "app" as const,
      fingerprint: "release-test",
    };
    const objectUrl = "https://release-assets.githubusercontent.com/shot.png?signature=test";

    it.effect(
      "downloads the exact release asset for a tag with a slash through the API without leaking auth on redirect",
      () => {
        const tag = "release%2Fv1";
        const requests: Array<{ url: string; authorization: string | undefined }> = [];
        const lookups: Array<GitHubRest.GitHubRestInput & { pinned: string | undefined }> = [];
        const downloadUrl = "https://api.github.com/repos/owner/private/releases/assets/42";
        return Effect.gen(function* () {
          const fetchMedia = yield* GitHubMediaFetch.make;
          const response = yield* fetchMedia({ url: url.replace("v1%2Btest", tag), headers: {} });
          expect(response?.status).toBe(200);
          expect(response && (yield* response.text)).toBe("release-image-bytes");
          expect(lookups).toMatchObject([
            {
              host: "github.com",
              operation: "getReleaseByTag",
              path: `repos/owner/private/releases/tags/${tag}`,
              pinned: "release-test-token",
            },
          ]);
          expect(requests).toEqual([
            { url: downloadUrl, authorization: "Bearer release-test-token" },
            { url: objectUrl, authorization: undefined },
          ]);
        }).pipe(
          Effect.provide(
            makeRestCredentialLayer(() => Effect.succeed(credential), {
              rest: (input) =>
                Effect.gen(function* () {
                  const pinned = yield* GitHubRequestPolicy.PinnedGitHubCredential;
                  lookups.push({
                    ...input,
                    pinned: pinned ? Redacted.value(pinned.token) : undefined,
                  });
                  return {
                    status: 200,
                    headers: {},
                    truncated: false,
                    invalidUtf8: false,
                    body: JSON.stringify({
                      assets: [
                        { id: 41, name: "shot #1%.png.bak" },
                        {
                          id: 42,
                          name: "shot #1%.png",
                          url: "https://untrusted.invalid/ignored",
                        },
                      ],
                    }),
                  };
                }),
            }),
          ),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              requests.push({ url: request.url, authorization: request.headers.authorization });
              if (request.url === downloadUrl) {
                expect(request.headers.accept).toBe("application/octet-stream");
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    new Response(null, { status: 302, headers: { location: objectUrl } }),
                  ),
                );
              }
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response("release-image-bytes", {
                    status: request.url === objectUrl ? 200 : 404,
                  }),
                ),
              );
            }),
          ),
          Effect.scoped,
        );
      },
    );

    it.effect.each(["no credential", "lookup fails"])(
      "loads public release bytes anonymously when %s",
      (mode) => {
        const requests: Array<{ url: string; authorization: string | undefined }> = [];
        const lookups: Array<string | undefined> = [];
        return Effect.gen(function* () {
          const fetchMedia = yield* GitHubMediaFetch.make;
          expect((yield* fetchMedia({ url, headers: {} }))?.status).toBe(200);
          expect(requests).toEqual([
            { url, authorization: undefined },
            { url: objectUrl, authorization: undefined },
          ]);
          // An app credential that cannot see the release hands on to the user's own.
          expect(lookups).toEqual(mode === "no credential" ? [] : ["app", "gh"]);
        }).pipe(
          Effect.provide(
            makeRestCredentialLayer(
              (host, options) => {
                expect(options?.repository).toBe("owner/private");
                return mode === "no credential"
                  ? Effect.fail(
                      new GitHubRequestPolicy.GitHubApiAuthenticationError({
                        host,
                        operation: "credential",
                      }),
                    )
                  : Effect.succeed({
                      ...credential,
                      source: options?.personal ? ("gh" as const) : ("app" as const),
                    });
              },
              {
                rest: () =>
                  Effect.gen(function* () {
                    lookups.push((yield* GitHubRequestPolicy.PinnedGitHubCredential)?.source);
                    return yield* new GitHubRequestPolicy.GitHubApiAuthenticationError({
                      host: "github.com",
                      operation: "getReleaseByTag",
                    });
                  }),
              },
            ),
          ),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              requests.push({ url: request.url, authorization: request.headers.authorization });
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  request.url === url
                    ? new Response(null, { status: 302, headers: { location: objectUrl } })
                    : new Response(null, { status: request.url === objectUrl ? 200 : 404 }),
                ),
              );
            }),
          ),
          Effect.scoped,
        );
      },
    );
  });

  it.effect(
    "returns upstream 304 Not Modified directly, after redirects, and on Git LFS revalidation",
    () => {
      const seen: Array<{
        readonly url: string;
        readonly authorization?: string;
        readonly ifNoneMatch?: string;
        readonly ifModifiedSince?: string;
      }> = [];
      return Effect.gen(function* () {
        const fetchMedia = yield* GitHubMediaFetch.make;

        const direct = yield* fetchMedia({
          url: "https://raw.githubusercontent.com/owner/repo/main/shot.png",
          headers: { "if-none-match": '"raw-v1"' },
        });
        expect(direct?.status).toBe(304);
        expect(direct?.headers.etag).toBe('"raw-v1"');

        const redirected = yield* fetchMedia({
          url: "https://github.com/user-attachments/assets/1a1842fb",
          headers: {
            "if-none-match": '"obj-v1"',
            "if-modified-since": "Mon, 01 Jan 2026 00:00:00 GMT",
          },
        });
        expect(redirected?.status).toBe(304);
        expect(redirected?.headers.etag).toBe('"obj-v1"');
        expect(seen.slice(-2)).toEqual([
          {
            url: "https://github.com/user-attachments/assets/1a1842fb",
            authorization: "Bearer signed-in",
            ifNoneMatch: '"obj-v1"',
            ifModifiedSince: "Mon, 01 Jan 2026 00:00:00 GMT",
          },
          {
            url: "https://objects.example.com/signed",
            ifNoneMatch: '"obj-v1"',
            ifModifiedSince: "Mon, 01 Jan 2026 00:00:00 GMT",
          },
        ]);

        const lfs = yield* fetchMedia({
          url: "https://raw.githubusercontent.com/owner/repo/HEAD/art/lfs.png",
          headers: { "if-none-match": '"lfs-v1"' },
        });
        expect(lfs?.status).toBe(304);
        expect(lfs?.headers.etag).toBe('"lfs-v1"');
        expect(seen.slice(-2)).toEqual([
          {
            url: "https://raw.githubusercontent.com/owner/repo/HEAD/art/lfs.png",
            authorization: "Bearer signed-in",
            ifNoneMatch: '"lfs-v1"',
          },
          {
            url: "https://media.githubusercontent.com/media/owner/repo/HEAD/art/lfs.png",
            authorization: "Bearer signed-in",
            ifNoneMatch: '"lfs-v1"',
          },
        ]);

        const lfsChanged = yield* fetchMedia({
          url: "https://raw.githubusercontent.com/owner/repo/HEAD/art/lfs.png",
          headers: { "if-none-match": '"lfs-v0"' },
        });
        expect(lfsChanged?.status).toBe(200);
        expect(lfsChanged?.headers["content-type"]).toBe("image/png");
      }).pipe(
        Effect.provide(makeRestCredentialLayer(() => Effect.succeed(SIGNED_IN))),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            const url = new URL(request.url);
            seen.push({
              url: request.url,
              ...(request.headers.authorization
                ? { authorization: request.headers.authorization }
                : {}),
              ...(request.headers["if-none-match"]
                ? { ifNoneMatch: request.headers["if-none-match"] }
                : {}),
              ...(request.headers["if-modified-since"]
                ? { ifModifiedSince: request.headers["if-modified-since"] }
                : {}),
            });
            const respond = (body: string | null, init: ResponseInit) =>
              Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, init)));
            if (url.hostname === "github.com") {
              return respond(null, {
                status: 302,
                headers: { location: "https://objects.example.com/signed" },
              });
            }
            if (url.hostname === "objects.example.com") {
              return respond(null, { status: 304, headers: { etag: '"obj-v1"' } });
            }
            if (url.pathname.endsWith("/lfs.png") && url.hostname === "raw.githubusercontent.com") {
              return respond(LFS_POINTER, {
                headers: { "content-type": "text/plain; charset=utf-8" },
              });
            }
            if (url.hostname === "media.githubusercontent.com") {
              return request.headers["if-none-match"] === '"lfs-v1"'
                ? respond(null, { status: 304, headers: { etag: '"lfs-v1"' } })
                : respond("lfs-image", {
                    status: 200,
                    headers: { "content-type": "image/png", etag: '"lfs-v1"' },
                  });
            }
            return respond(null, { status: 304, headers: { etag: '"raw-v1"' } });
          }),
        ),
      );
    },
  );

  it.effect(
    "resolves private-repo LFS signed URLs with pinned credentials, caches across ranges, and isolates accounts",
    () => {
      const sha = "0123456789abcdef0123456789abcdef01234567";
      const rawUrl = `https://raw.githubusercontent.com/alice/fork-repo/${sha}/docs/build.png?raw=true`;
      const directMediaUrl = `https://media.githubusercontent.com/media/alice/fork-repo/${sha}/docs/build.png`;
      const expired = new Set<string>();
      const pinnedFingerprints: Array<string | null> = [];
      let mintCount = 0;

      const fixture = makeLfsFixture({
        onRest: (_input, pinned) => {
          pinnedFingerprints.push(pinned?.credentialFingerprint ?? null);
          mintCount += 1;
          return contentsOk(
            JSON.stringify({
              type: "file",
              download_url: `${directMediaUrl}?token=${pinned?.credentialFingerprint ?? "none"}-${mintCount}`,
              encoding: "base64",
              content: Buffer.from(LFS_POINTER).toString("base64"),
            }),
          );
        },
        onHttp: ({ url, authorization, range }) => {
          if (url.hostname === "raw.githubusercontent.com") {
            return range
              ? new Response(null, { status: 416 })
              : new Response(LFS_POINTER, {
                  status: 200,
                  headers: { "content-type": "text/plain; charset=utf-8" },
                });
          }
          const token = url.searchParams.get("token");
          if (!token || authorization || expired.has(url.href)) {
            return new Response(null, { status: 404 });
          }
          return new Response("png-bytes", {
            status: range ? 206 : 200,
            headers: { "content-type": "application/octet-stream" },
          });
        },
      });

      return Effect.gen(function* () {
        const fetchMedia = yield* GitHubMediaFetch.make;

        // Cold raw fetch under PR repository scope (fork PR uses PR repository's account, accepts octet-stream).
        const first = yield* fetchMedia({ url: rawUrl, headers: {}, repository: PR_REPOSITORY });
        expect(first?.status).toBe(200);
        expect(fixture.restScopes).toEqual([PR_REPOSITORY]);
        expect(pinnedFingerprints).toEqual(["fp-a"]);
        expect(fixture.httpRequests).toEqual([
          { url: rawUrl, authorization: "Bearer fp-a" },
          { url: `${directMediaUrl}?raw=true`, authorization: "Bearer fp-a" },
          { url: `${directMediaUrl}?token=fp-a-1` },
        ]);

        // Direct media range request reuses the cached signed URL without Bearer auth.
        const ranged = yield* fetchMedia({
          url: directMediaUrl,
          headers: { range: "bytes=0-15" },
          repository: PR_REPOSITORY,
        });
        expect(ranged?.status).toBe(206);
        expect(fixture.restCalls).toHaveLength(1);

        // Early 404 expiry evicts cache and mints a fresh signed URL.
        expired.add(`${directMediaUrl}?token=fp-a-1`);
        expect(
          (yield* fetchMedia({ url: directMediaUrl, headers: {}, repository: PR_REPOSITORY }))
            ?.status,
        ).toBe(200);
        expect(fixture.restCalls).toHaveLength(2);

        // Switching accounts never reuses the previous signed URL, and a headerless cold 416 still resolves LFS.
        fixture.state.account = "personal-gh";
        const switched = yield* fetchMedia({
          url: rawUrl,
          headers: { range: "bytes=4096-" },
          repository: PR_REPOSITORY,
        });
        expect(switched?.status).toBe(206);
        expect(fixture.restCalls).toHaveLength(3);
        expect(pinnedFingerprints.at(-1)).toBe("personal-gh");

        // Mixed-case repository URL shares the same cache entry.
        const mixedCase = yield* fetchMedia({
          url: `https://media.githubusercontent.com/media/Alice/Fork-Repo/${sha}/docs/build.png`,
          headers: {},
          repository: PR_REPOSITORY,
        });
        expect(mixedCase?.status).toBe(200);
        expect(fixture.restCalls).toHaveLength(3);
      }).pipe(Effect.provide(fixture.layer));
    },
  );

  it.effect(
    "preserves signed and upstream errors instead of returning LFS pointers, handles slash branches and App fallback, and rejects untrusted hosts",
    () => {
      let signedDownloadStatus = 200;
      let signedDownloadHtmlOnce = false;
      let directMediaErrorStatus: number | null = null;
      let contentsErrorStatus: number | null = null;
      let downloadUrl =
        "https://media.githubusercontent.com/media/acme/private-repo/feat/ui/art/shot%201.png?token=ok";

      const fixture = makeLfsFixture({
        onRest: (input, pinned) => {
          if (contentsErrorStatus !== null) {
            return Effect.fail(
              new GitHubRequestPolicy.GitHubApiResponseError({
                host: "github.com",
                operation: input.operation,
                status: contentsErrorStatus,
              }),
            );
          }
          if (pinned?.source === "app") {
            return Effect.fail(
              new GitHubRequestPolicy.GitHubApiNotFoundError({
                host: "github.com",
                operation: input.operation,
              }),
            );
          }
          if (input.path.endsWith("?ref=feat")) {
            return contentsOk(`[{"type":"file","name":"huge-dir-entry"}`, true);
          }
          if (input.path.endsWith("?ref=ambig")) {
            return contentsOk(
              JSON.stringify({
                type: "file",
                download_url:
                  "https://media.githubusercontent.com/media/acme/private-repo/ambig/branch/shot.png?token=wrong-ref",
                encoding: "base64",
                content: Buffer.from(
                  `version https://git-lfs.github.com/spec/v1\noid sha256:${"b".repeat(64)}\nsize 999\n`,
                ).toString("base64"),
              }),
            );
          }
          if (input.path.endsWith("?ref=ambig%2Fbranch")) {
            return contentsOk(
              JSON.stringify({
                type: "file",
                download_url:
                  "https://media.githubusercontent.com/media/acme/private-repo/ambig/branch/shot.png?token=ok",
                encoding: "base64",
                content: Buffer.from(LFS_POINTER).toString("base64"),
              }),
            );
          }
          if (input.path.endsWith("?ref=wrongonly")) {
            return contentsOk(
              JSON.stringify({
                type: "file",
                download_url:
                  "https://media.githubusercontent.com/media/acme/private-repo/wrongonly/sub/shot.png?token=ok",
                encoding: "base64",
                content: Buffer.from(
                  `version https://git-lfs.github.com/spec/v1\noid sha256:${"c".repeat(64)}\nsize 512\n`,
                ).toString("base64"),
              }),
            );
          }
          if (input.path.endsWith("/raced-non-lfs.png?ref=main")) {
            return contentsOk(
              JSON.stringify({
                type: "file",
                download_url:
                  "https://raw.githubusercontent.com/acme/private-repo/main/raced-non-lfs.png",
              }),
            );
          }
          if (input.path.endsWith("?ref=wrongonly%2Fsub")) {
            return Effect.fail(
              new GitHubRequestPolicy.GitHubApiNotFoundError({
                host: "github.com",
                operation: input.operation,
              }),
            );
          }
          return contentsOk(
            JSON.stringify({
              type: "file",
              download_url: downloadUrl,
              ...(input.path.includes("/no-content.png")
                ? {}
                : { encoding: "base64", content: Buffer.from(LFS_POINTER).toString("base64") }),
            }),
          );
        },
        onHttp: ({ url, authorization, range }) => {
          if (url.hostname === "raw.githubusercontent.com") {
            if (url.searchParams.get("token") === "expired") {
              return new Response(null, { status: 404 });
            }
            if (range && url.pathname.endsWith("/ambig/branch/shot.png")) {
              return new Response(null, { status: 416 });
            }
            if (url.pathname.endsWith("/probe-fail/branch/shot.png")) {
              return new Response(null, { status: range ? 416 : 503 });
            }
            if (url.pathname.endsWith("/ambig/branch/small.txt")) {
              return new Response("hello plain text", {
                status: 200,
                headers: { "content-type": "text/plain; charset=utf-8" },
              });
            }
            if (range && url.pathname.endsWith("/raced-non-lfs.png")) {
              return new Response(LFS_POINTER.slice(0, 32), {
                status: 206,
                headers: {
                  "content-type": "text/plain; charset=utf-8",
                  "content-range": `bytes 0-31/${LFS_POINTER.length}`,
                },
              });
            }
            if (authorization === "Bearer app-uncovered") {
              return url.pathname.endsWith("/html-on-app.png")
                ? new Response("<html>login</html>", {
                    status: 200,
                    headers: { "content-type": "text/html; charset=utf-8" },
                  })
                : new Response("404: Not Found", { status: 404 });
            }
            if (url.pathname.endsWith("/large-non-lfs.png")) {
              return new Response("direct-png", {
                status: 200,
                headers: { "content-type": "image/png" },
              });
            }
            if (url.pathname.endsWith("/large-416.png")) {
              return new Response(null, {
                status: 416,
                headers: { "content-range": "bytes */76543" },
              });
            }
            if (url.pathname.endsWith(".svg")) {
              return new Response(url.pathname.endsWith("/lfs.svg") ? LFS_POINTER : "<svg/>", {
                status: 200,
                headers: { "content-type": "image/svg+xml" },
              });
            }
            if (url.pathname.endsWith("/missing.png")) {
              return new Response("404: Not Found", {
                status: 404,
                headers: { "content-type": "text/plain; charset=utf-8" },
              });
            }
            if (url.pathname.endsWith("/notes.txt")) {
              return new Response("x".repeat(2048), {
                status: 200,
                headers: {
                  "content-type": "text/plain; charset=utf-8",
                  "content-length": "2048",
                },
              });
            }
            return new Response(LFS_POINTER, {
              status: 200,
              headers: { "content-type": "text/plain; charset=utf-8" },
            });
          }
          if (url.searchParams.get("token") === "ok" && !authorization) {
            if (signedDownloadHtmlOnce) {
              signedDownloadHtmlOnce = false;
              return new Response("<html>login</html>", {
                status: 200,
                headers: { "content-type": "text/html; charset=utf-8" },
              });
            }
            return new Response(signedDownloadStatus === 200 ? "png-bytes" : null, {
              status: signedDownloadStatus,
              headers: signedDownloadStatus === 200 ? { "content-type": "image/png" } : {},
            });
          }
          return new Response(null, { status: directMediaErrorStatus ?? 404 });
        },
      });

      return Effect.gen(function* () {
        const fetchMedia = yield* GitHubMediaFetch.make;
        const rawStatus = (name: string) =>
          fetchMedia({
            url: `https://raw.githubusercontent.com/acme/private-repo/main/${name}`,
            headers: {},
          }).pipe(Effect.map((response) => response?.status));

        // 1. Direct media URL for a non-LFS file succeeds via raw.githubusercontent.com with 0 REST calls.
        const directNonLfs = yield* fetchMedia({
          url: "https://media.githubusercontent.com/media/acme/private-repo/main/large-non-lfs.png",
          headers: {},
        });
        expect(directNonLfs?.status).toBe(200);
        expect(fixture.restCalls).toHaveLength(0);

        // GitHub labels an SVG's pointer image/svg+xml; only a real pointer leaves the raw host.
        const svgBody = (name: string) =>
          fetchMedia({
            url: `https://raw.githubusercontent.com/acme/private-repo/main/${name}`,
            headers: {},
          }).pipe(Effect.flatMap((response) => response?.text ?? Effect.succeed(null)));
        expect(yield* svgBody("lfs.svg")).toBe("png-bytes");
        fixture.state.signedOut = true;
        expect(yield* svgBody("plain.svg")).toBe("<svg/>");
        fixture.state.signedOut = false;
        expect(yield* rawStatus("no-content.png")).toBe(404);
        fixture.restCalls.length = 0;

        // 2. Truncated directory array on an earlier slash split continues to the real branch,
        // and explicit refs/heads/feat%2Fui plus malformed % paths resolve cleanly.
        const slashBranch = yield* fetchMedia({
          url: "https://media.githubusercontent.com/media/acme/private-repo/feat/ui/art/shot%201.png",
          headers: {},
        });
        expect(slashBranch?.status).toBe(200);
        expect(fixture.restCalls.map((c) => c.path)).toEqual([
          "repos/acme/private-repo/contents/ui/art/shot%201.png?ref=feat",
          "repos/acme/private-repo/contents/art/shot%201.png?ref=feat%2Fui",
        ]);

        // Cached signed URL returning 200 text/html is evicted and reminted instead of served.
        signedDownloadHtmlOnce = true;
        const afterHtml = yield* fetchMedia({
          url: "https://media.githubusercontent.com/media/acme/private-repo/feat/ui/art/shot%201.png",
          headers: {},
        });
        expect(afterHtml?.status).toBe(200);
        expect(afterHtml?.headers["content-type"]).toBe("image/png");
        expect(fixture.restCalls).toHaveLength(4);

        const encodedRefAndPercent = yield* fetchMedia({
          url: "https://raw.githubusercontent.com/acme/private-repo/refs/heads/feat%2Fui/art/100%%20ok.png",
          headers: {},
        });
        expect(encodedRefAndPercent?.status).toBe(200);
        expect(fixture.restCalls.at(-1)?.path).toBe(
          "repos/acme/private-repo/contents/art/100%25%20ok.png?ref=refs%2Fheads%2Ffeat%2Fui",
        );

        // Ambiguous split where an earlier ref (`ambig`) holds a different LFS pointer continues
        // to the longer ref (`ambig/branch`) whose pointer matches — even on a cold ranged 416 —
        // and never falls back to a mismatched signed candidate (`wrongonly`).
        const disambiguated = yield* fetchMedia({
          url: "https://raw.githubusercontent.com/acme/private-repo/ambig/branch/shot.png",
          headers: { range: "bytes=4096-" },
        });
        expect(disambiguated?.status).toBe(200);
        expect(fixture.restCalls.slice(-2).map((c) => c.path)).toEqual([
          "repos/acme/private-repo/contents/branch/shot.png?ref=ambig",
          "repos/acme/private-repo/contents/shot.png?ref=ambig%2Fbranch",
        ]);
        expect(
          (yield* fetchMedia({
            url: "https://raw.githubusercontent.com/acme/private-repo/wrongonly/sub/shot.png",
            headers: {},
          }))?.status,
        ).toBe(404);
        // Failed un-ranged disambiguation probe (503) propagates 503 instead of guessing a split,
        // non-pointer text on a multi-candidate ref skips REST, and a ranged 206 pointer on a
        // raced non-LFS lookup never leaks pointer bytes (returns 502).
        expect(
          (yield* fetchMedia({
            url: "https://raw.githubusercontent.com/acme/private-repo/probe-fail/branch/shot.png",
            headers: { range: "bytes=4096-" },
          }))?.status,
        ).toBe(503);
        const restCallsBeforeText = fixture.restCalls.length;
        const smallText = yield* fetchMedia({
          url: "https://raw.githubusercontent.com/acme/private-repo/ambig/branch/small.txt",
          headers: {},
        });
        expect(smallText?.status).toBe(200);
        expect(fixture.restCalls).toHaveLength(restCallsBeforeText);
        expect(yield* rawStatus("raced-non-lfs.png")).toBe(502);
        expect(
          (yield* fetchMedia({
            url: "https://raw.githubusercontent.com/acme/private-repo/main/raced-non-lfs.png",
            headers: { range: "bytes=0-31" },
          }))?.status,
        ).toBe(502);

        // 3. Upstream errors (media 503, signed-out media 404, Contents 503, signed download 403)
        // never leak the 200 text/plain LFS pointer.
        directMediaErrorStatus = 503;
        expect(yield* rawStatus("outage.png")).toBe(503);
        directMediaErrorStatus = null;

        fixture.state.signedOut = true;
        expect(yield* rawStatus("signed-out.png")).toBe(404);
        fixture.state.signedOut = false;

        contentsErrorStatus = 503;
        expect(yield* rawStatus("contents-503.png")).toBe(503);
        contentsErrorStatus = null;

        signedDownloadStatus = 403;
        expect(yield* rawStatus("denied.png")).toBe(403);
        signedDownloadStatus = 200;

        // 4. App token refused (404 or login HTML on raw or direct-media fallback) retries with
        // personal credentials, and an expired ?token= raw URL recovers with Bearer auth.
        fixture.state.account = "app-uncovered";
        fixture.state.source = "app";
        fixture.state.personal = "personal-fallback";
        expect(yield* rawStatus("app-fallback.png")).toBe(200);
        const primaryRawAfterHtml = yield* fetchMedia({
          url: "https://raw.githubusercontent.com/acme/private-repo/main/html-on-app.png",
          headers: {},
        });
        expect(primaryRawAfterHtml?.status).toBe(200);
        expect(primaryRawAfterHtml?.headers["content-type"]).toBe("image/png");
        const directMediaAfterHtml = yield* fetchMedia({
          url: "https://media.githubusercontent.com/media/acme/private-repo/main/html-on-app.png",
          headers: {},
        });
        expect(directMediaAfterHtml?.status).toBe(200);
        expect(directMediaAfterHtml?.headers["content-type"]).toBe("image/png");
        fixture.state.account = "fp-a";
        fixture.state.source = "gh";
        fixture.state.personal = null;

        expect(
          (yield* fetchMedia({
            url: "https://raw.githubusercontent.com/acme/private-repo/main/expired-raw.png?token=expired",
            headers: {},
          }))?.status,
        ).toBe(200);

        // 5. Untrusted download_url host is rejected (never fetched) and returns 404 rather than 200 pointer.
        downloadUrl = "https://evil.example.com/steal.png?token=bad";
        expect(yield* rawStatus("untrusted.png")).toBe(404);
        expect(fixture.httpRequests.some((r) => r.url === downloadUrl)).toBe(false);

        // 6. 404 text/plain, >1KB non-LFS text/plain, and >1KB 416 skip LFS and Contents API calls.
        const callsBefore = fixture.restCalls.length;
        expect(yield* rawStatus("missing.png")).toBe(404);
        expect(yield* rawStatus("notes.txt")).toBe(200);
        expect(yield* rawStatus("large-416.png")).toBe(416);
        expect(fixture.restCalls).toHaveLength(callsBefore);
      }).pipe(Effect.provide(fixture.layer));
    },
  );
});
