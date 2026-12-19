import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";

import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubMediaFetch from "./gitHubMediaFetch.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRest from "./GitHubRest.ts";

const PR_REPOSITORY = "enterprise/private";

/** An SSO organization: the upload URL answers with a sign-in page, a rendered signed URL with bytes. */
const makeSsoFixture = (uploadUrl: string) => {
  const state = { account: "account-a", expired: new Set<string>() };
  const rendered: Array<GitHubRest.GitHubRestInput> = [];
  const signedUrls: Array<string> = [];
  const requests: Array<{ url: string; authorization?: string; range?: string }> = [];
  /** The repositories credential lookups and renders were scoped to. */
  const credentialScopes: Array<string | null | undefined> = [];
  const renderScopes: Array<string | null> = [];
  const credential = (
    _host: string,
    options?: { readonly personal?: boolean; readonly repository?: string | null },
  ) =>
    Effect.sync(
      () => (
        credentialScopes.push(options?.repository),
        {
          token: Redacted.make(state.account),
          fingerprint: state.account,
          source: "gh" as const,
        }
      ),
    );
  const layer = Layer.mergeAll(
    Layer.mock(GitHubRest.GitHubRest)({
      credential,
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

describe("GitHubMediaFetch", () => {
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
        Layer.mock(GitHubRest.GitHubRest)({
          credential: (host) =>
            ++lookups === 1
              ? Effect.fail(new GitHubCredentials.GitHubNotSignedInError({ host }))
              : Effect.succeed({
                  token: Redacted.make("signed-in"),
                  source: "gh" as const,
                  fingerprint: "fingerprint",
                }),
        }),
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
      Effect.provide(
        Layer.mock(GitHubRest.GitHubRest)({
          credential: () =>
            Effect.succeed({
              token: Redacted.make("signed-in"),
              source: "gh" as const,
              fingerprint: "fingerprint",
            }),
        }),
      ),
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

  it.effect(
    "returns upstream 304 Not Modified directly, after redirects, and on Git LFS revalidation",
    () => {
      const seen: Array<{
        readonly url: string;
        readonly authorization?: string;
        readonly ifNoneMatch?: string;
        readonly ifModifiedSince?: string;
      }> = [];
      const oid = "5a8f16132efe3eb67a8dea335571beac2745147010dabcedde78dbe708e6bccd";
      const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize 24\n`;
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
        Effect.provide(
          Layer.mock(GitHubRest.GitHubRest)({
            credential: () =>
              Effect.succeed({
                token: Redacted.make("signed-in"),
                source: "gh" as const,
                fingerprint: "fingerprint",
              }),
          }),
        ),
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
              return respond(pointer, { headers: { "content-type": "text/plain; charset=utf-8" } });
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
        Effect.scoped,
      );
    },
  );

  it.effect(
    "renders a private upload through POST /markdown when the direct GET answers 404",
    () => {
      const uploadUrl = "https://github.com/user-attachments/assets/private-upload-404";
      const signedUrl =
        "https://private-user-images.githubusercontent.com/1/shot.png?jwt=private-jwt";
      const requests: Array<{
        readonly url: string;
        readonly method: string;
        readonly authorization?: string;
      }> = [];

      const httpClient = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            requests.push({
              url: request.url,
              method: request.method,
              ...(request.headers.authorization
                ? { authorization: request.headers.authorization }
                : {}),
            });
            if (request.url === uploadUrl) {
              return HttpClientResponse.fromWeb(
                request,
                new Response("Not Found", {
                  status: 404,
                  headers: { "content-type": "text/plain; charset=utf-8" },
                }),
              );
            }
            if (request.url === "https://api.github.com/markdown") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(`<p><img src="${signedUrl}" alt=""></p>`, {
                  status: 200,
                  headers: { "content-type": "text/html; charset=utf-8" },
                }),
              );
            }
            if (request.url === signedUrl) {
              return HttpClientResponse.fromWeb(
                request,
                new Response("png-bytes", {
                  status: 200,
                  headers: { "content-type": "image/png" },
                }),
              );
            }
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }));
          }),
        ),
      );

      const credentials = Layer.mock(GitHubCredentials.GitHubCredentials)({
        get: (host) =>
          Effect.succeed({
            host,
            token: Redacted.make("ghu_token"),
            source: "gh" as const,
            fingerprint: `${host}:ghu_token`,
          }),
        saved: () => Effect.succeedNone,
        fingerprint: (host, token) => Effect.succeed(`${host}:${token}`),
        invalidate: () => Effect.void,
      });

      const appSignedOut = Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
        enabled: false,
        token: () => Effect.succeedNone,
        invalidate: () => Effect.void,
      });

      const restLayer = GitHubRest.layer.pipe(
        Layer.provideMerge(credentials),
        Layer.provideMerge(appSignedOut),
        Layer.provideMerge(GitHubQuota.layer),
        Layer.provideMerge(SourceControlRateLimit.layer),
        Layer.provideMerge(httpClient),
      );

      return Effect.gen(function* () {
        const fetchMedia = yield* GitHubMediaFetch.make;
        const response = yield* fetchMedia({
          url: uploadUrl,
          headers: {},
          repository: PR_REPOSITORY,
        });
        expect(response?.status).toBe(200);
        expect(requests).toEqual([
          { url: uploadUrl, method: "GET", authorization: "Bearer ghu_token" },
          {
            url: "https://api.github.com/markdown",
            method: "POST",
            authorization: "Bearer ghu_token",
          },
          { url: signedUrl, method: "GET" },
        ]);
      }).pipe(Effect.provide(restLayer), Effect.scoped);
    },
  );

  it.effect(
    "uses the GitHub App sign-in credential when gh is not signed in, and falls back to personal when the app lacks repo access",
    () => {
      const appRepo = "org/app-installed";
      const personalOnlyRepo = "org/personal-only";
      const appUploadUrl = "https://github.com/user-attachments/assets/app-only-upload";
      const personalUploadUrl = "https://github.com/user-attachments/assets/personal-only-upload";
      const appSignedUrl =
        "https://private-user-images.githubusercontent.com/1/app.png?jwt=app-jwt";
      const personalSignedUrl =
        "https://private-user-images.githubusercontent.com/1/personal.png?jwt=personal-jwt";
      const rawUrl = `https://raw.githubusercontent.com/${personalOnlyRepo}/main/shot.png`;

      let personalAvailable = false;
      const seenAuth: Array<{ readonly url: string; readonly authorization?: string }> = [];

      const httpClient = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            const authorization = request.headers.authorization;
            seenAuth.push({
              url: request.url,
              ...(authorization ? { authorization } : {}),
            });
            if (request.url === appUploadUrl || request.url === personalUploadUrl) {
              return HttpClientResponse.fromWeb(
                request,
                new Response("Not Found", {
                  status: 404,
                  headers: { "content-type": "text/plain; charset=utf-8" },
                }),
              );
            }
            if (request.url === "https://api.github.com/markdown") {
              const rawBody =
                request.body._tag === "Uint8Array"
                  ? new TextDecoder().decode(request.body.body)
                  : "";
              const parsed = JSON.parse(rawBody) as { text: string; context: string };
              if (authorization === "Bearer ghu_app" && parsed.context === appRepo) {
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(`<p><img src="${appSignedUrl}" alt=""></p>`, {
                    status: 200,
                    headers: { "content-type": "text/html; charset=utf-8" },
                  }),
                );
              }
              if (authorization === "Bearer gho_personal" && parsed.context === personalOnlyRepo) {
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(`<p><img src="${personalSignedUrl}" alt=""></p>`, {
                    status: 200,
                    headers: { "content-type": "text/html; charset=utf-8" },
                  }),
                );
              }
              // GitHub returns HTTP 200 with the unsigned URL when the token cannot read `context`.
              return HttpClientResponse.fromWeb(
                request,
                new Response(`<p><img src="${personalUploadUrl}" alt=""></p>`, {
                  status: 200,
                  headers: { "content-type": "text/html; charset=utf-8" },
                }),
              );
            }
            if (request.url === appSignedUrl || request.url === personalSignedUrl) {
              return HttpClientResponse.fromWeb(
                request,
                new Response("png-bytes", {
                  status: 200,
                  headers: { "content-type": "image/png" },
                }),
              );
            }
            if (request.url === rawUrl) {
              return HttpClientResponse.fromWeb(
                request,
                new Response(authorization === "Bearer gho_personal" ? "png-bytes" : "Not Found", {
                  status: authorization === "Bearer gho_personal" ? 200 : 404,
                  headers: {
                    "content-type":
                      authorization === "Bearer gho_personal" ? "image/png" : "text/plain",
                  },
                }),
              );
            }
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }));
          }),
        ),
      );

      const credentials = Layer.mock(GitHubCredentials.GitHubCredentials)({
        get: (host) =>
          personalAvailable
            ? Effect.succeed({
                host,
                token: Redacted.make("gho_personal"),
                source: "gh" as const,
                fingerprint: `${host}:gho_personal`,
              })
            : Effect.fail(new GitHubCredentials.GitHubNotSignedInError({ host })),
        saved: () => Effect.succeedNone,
        fingerprint: (host, token) => Effect.succeed(`${host}:${token}`),
        invalidate: () => Effect.void,
      });

      const appSignedIn = Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
        enabled: true,
        token: () => Effect.succeedSome("ghu_app"),
        invalidate: () => Effect.void,
      });

      const restLayer = GitHubRest.layer.pipe(
        Layer.provideMerge(credentials),
        Layer.provideMerge(appSignedIn),
        Layer.provideMerge(GitHubQuota.layer),
        Layer.provideMerge(SourceControlRateLimit.layer),
        Layer.provideMerge(httpClient),
      );

      return Effect.gen(function* () {
        const fetchMedia = yield* GitHubMediaFetch.make;

        // App-only sign-in (no gh CLI): loads private upload via POST /markdown with the app token.
        const appResponse = yield* fetchMedia({
          url: appUploadUrl,
          headers: {},
          repository: appRepo,
        });
        expect(appResponse?.status).toBe(200);

        // App lacks access to `personalOnlyRepo`, while gh (`personal`) has access:
        // falls back to personal for both user-attachments and raw.githubusercontent.com.
        personalAvailable = true;
        seenAuth.length = 0;
        const fallbackUpload = yield* fetchMedia({
          url: personalUploadUrl,
          headers: {},
          repository: personalOnlyRepo,
        });
        expect(fallbackUpload?.status).toBe(200);
        expect(seenAuth).toEqual([
          { url: personalUploadUrl, authorization: "Bearer ghu_app" },
          { url: "https://api.github.com/markdown", authorization: "Bearer ghu_app" },
          { url: personalUploadUrl, authorization: "Bearer gho_personal" },
          { url: "https://api.github.com/markdown", authorization: "Bearer gho_personal" },
          { url: personalSignedUrl },
        ]);

        const fallbackRaw = yield* fetchMedia({
          url: rawUrl,
          headers: {},
          repository: personalOnlyRepo,
        });
        expect(fallbackRaw?.status).toBe(200);
      }).pipe(Effect.provide(restLayer), Effect.scoped);
    },
  );
});
