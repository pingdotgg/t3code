import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubMediaFetch from "./gitHubMediaFetch.ts";
import * as GitHubRest from "./GitHubRest.ts";

const PR_REPOSITORY = "enterprise/private";

/** An SSO organization: the upload URL answers with a sign-in page, a rendered signed URL with bytes. */
const makeSsoFixture = (uploadUrl: string) => {
  const state = { account: "account-a", expired: new Set<string>() };
  const rendered: Array<GitHubRest.GitHubRestInput> = [];
  const signedUrls: Array<string> = [];
  const requests: Array<{ url: string; authorization?: string; range?: string }> = [];
  const credential = (host: string) =>
    Effect.sync(() => ({
      host,
      token: Redacted.make(state.account),
      fingerprint: state.account,
      source: "gh" as const,
    }));
  const layer = Layer.mergeAll(
    Layer.mock(GitHubCredentials.GitHubCredentials)({ get: credential }),
    Layer.mock(GitHubRest.GitHubRest)({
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
  return { layer, state, rendered, signedUrls, requests };
};

describe("GitHubMediaFetch", () => {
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
        Layer.merge(
          Layer.mock(GitHubRest.GitHubRest)({}),
          Layer.mock(GitHubCredentials.GitHubCredentials)({
            get: (host) => Effect.fail(new GitHubCredentials.GitHubNotSignedInError({ host })),
          }),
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

  it.effect("reads an Enterprise Server file through that host's API with its token", () => {
    const requests: Array<{ url: string; authorization?: string; accept?: string }> = [];
    const hosts: Array<string> = [];
    return Effect.gen(function* () {
      const fetchMedia = yield* GitHubMediaFetch.make;
      const enterprise = yield* fetchMedia({
        url: "https://raw.ghe.example.com/owner/repo/0123456789abcdef0123456789abcdef01234567/a.png",
        headers: {},
        host: "ghe.example.com",
      });
      expect(enterprise?.status).toBe(200);
      // `feature/x` is a branch, so the first split's ref does not exist.
      const branch = yield* fetchMedia({
        url: "https://raw.ghe.example.com/owner/repo/feature/x/d.gif",
        headers: {},
        host: "ghe.example.com",
      });
      expect(branch?.status).toBe(200);
      // An upload's signed storage URL is on the same host and refuses the token.
      const upload = yield* fetchMedia({
        url: "https://ghe.example.com/user-attachments/assets/abc-123",
        headers: {},
        host: "ghe.example.com",
      });
      expect(upload?.status).toBe(200);
      // A github.com image in an Enterprise pull request keeps github.com's account.
      yield* fetchMedia({
        url: "https://raw.githubusercontent.com/owner/repo/main/b.png",
        headers: {},
        host: "ghe.example.com",
      });
      // A request naming another host cannot borrow the Enterprise token.
      yield* fetchMedia({
        url: "https://raw.elsewhere.example/owner/repo/main/c.png",
        headers: {},
        host: "ghe.example.com",
      });
      expect(hosts).toEqual([
        "ghe.example.com",
        "ghe.example.com",
        "ghe.example.com",
        "github.com",
        "github.com",
      ]);
      const enterpriseRead = {
        authorization: "Bearer token-ghe.example.com",
        accept: "application/vnd.github.raw",
      };
      expect(requests).toEqual([
        {
          url: "https://ghe.example.com/api/v3/repos/owner/repo/contents/a.png?ref=0123456789abcdef0123456789abcdef01234567",
          ...enterpriseRead,
        },
        {
          url: "https://ghe.example.com/api/v3/repos/owner/repo/contents/x/d.gif?ref=feature",
          ...enterpriseRead,
        },
        {
          url: "https://ghe.example.com/api/v3/repos/owner/repo/contents/d.gif?ref=feature%2Fx",
          ...enterpriseRead,
        },
        {
          url: "https://ghe.example.com/user-attachments/assets/abc-123",
          authorization: "Bearer token-ghe.example.com",
        },
        { url: "https://ghe.example.com/storage/abc-123?token=signed" },
        {
          url: "https://raw.githubusercontent.com/owner/repo/main/b.png",
          authorization: "Bearer token-github.com",
        },
        { url: "https://raw.elsewhere.example/owner/repo/main/c.png" },
      ]);
    }).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(GitHubRest.GitHubRest)({}),
          Layer.mock(GitHubCredentials.GitHubCredentials)({
            get: (host) => {
              hosts.push(host);
              return Effect.succeed({
                host,
                token: Redacted.make(`token-${host}`),
                source: "gh" as const,
                fingerprint: host,
              });
            },
          }),
        ),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          requests.push({
            url: request.url,
            ...(request.headers.authorization
              ? { authorization: request.headers.authorization }
              : {}),
            ...(request.headers.accept ? { accept: request.headers.accept } : {}),
          });
          const url = new URL(request.url);
          const location =
            url.pathname === "/user-attachments/assets/abc-123"
              ? "/storage/abc-123?token=signed"
              : undefined;
          const status =
            location !== undefined
              ? 302
              : url.search === "?ref=feature" ||
                  (url.pathname.startsWith("/storage/") && request.headers.authorization)
                ? 404
                : 200;
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(null, {
                status,
                headers: { "content-type": "image/png", ...(location ? { location } : {}) },
              }),
            ),
          );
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
        Layer.merge(
          Layer.mock(GitHubRest.GitHubRest)({}),
          Layer.mock(GitHubCredentials.GitHubCredentials)({
            get: (host) =>
              ++lookups === 1
                ? Effect.fail(new GitHubCredentials.GitHubNotSignedInError({ host }))
                : Effect.succeed({
                    host,
                    token: Redacted.make("signed-in"),
                    source: "gh" as const,
                    fingerprint: "fingerprint",
                  }),
          }),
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
      Effect.provide(
        Layer.merge(
          Layer.mock(GitHubRest.GitHubRest)({}),
          Layer.mock(GitHubCredentials.GitHubCredentials)({
            get: (host) =>
              Effect.succeed({
                host,
                token: Redacted.make("signed-in"),
                source: "gh" as const,
                fingerprint: "fingerprint",
              }),
          }),
        ),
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
          Layer.merge(
            Layer.mock(GitHubRest.GitHubRest)({}),
            Layer.mock(GitHubCredentials.GitHubCredentials)({
              get: (host) =>
                Effect.succeed({
                  host,
                  token: Redacted.make("signed-in"),
                  source: "gh" as const,
                  fingerprint: "fingerprint",
                }),
            }),
          ),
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
});
