import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { environmentId, env, fixture } from "../service/Spaces.testkit.ts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  BOOKMARK_BODY_MAX_BYTES,
  SpaceBookmarkFetcher,
  makeFetcher,
  type BookmarkHop,
} from "./BookmarkFetcher.ts";
import * as SpaceBookmarkService from "./SpaceBookmarkService.ts";

const page = (bytes = new TextEncoder().encode("<head><title>Hello</title></head>")) =>
  ({
    _tag: "response",
    status: 200,
    contentType: "text/html; charset=utf-8",
    bytes,
    capped: false,
  }) satisfies BookmarkHop;
const redirect = (location: string) => ({ _tag: "redirect", location }) satisfies BookmarkHop;

const scripted = (hops: (url: URL) => Effect.Effect<BookmarkHop>) => {
  const requested: Array<string> = [];
  const fetcher = SpaceBookmarkFetcher.of({
    fetchOnce: (url) => {
      requested.push(url.href);
      return hops(url);
    },
  });
  return { requested, fetcher };
};

const previewWith = (fetcher: SpaceBookmarkFetcher["Service"]) =>
  SpaceBookmarkService.make.pipe(Effect.provideService(SpaceBookmarkFetcher, fetcher));

const preview = (service: SpaceBookmarkService.SpaceBookmarkService["Service"], url: string) =>
  service.preview({ environmentId, url });

const respond = (
  responses: Readonly<Record<string, () => Response>>,
  seen: Array<{ readonly url: string; readonly headers: Readonly<Record<string, string>> }> = [],
) =>
  HttpClient.make((request) => {
    seen.push({ url: request.url, headers: { ...request.headers } });
    const build = responses[request.url];
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        build === undefined ? new Response("missing", { status: 404 }) : build(),
      ),
    );
  });

const html = (body: string, headers: Record<string, string> = {}) =>
  new Response(body, { headers: { "content-type": "text/html", ...headers } });

class UnknownHost extends Schema.TaggedError<UnknownHost>()("UnknownHost", {}) {}

const resolving = (table: Readonly<Record<string, ReadonlyArray<string>>>) => (host: string) =>
  table[host] === undefined
    ? Effect.fail(new UnknownHost())
    : Effect.succeed(
        table[host].map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
      );

it.layer(NodeServices.layer)("Bookmark previews", (it) => {
  it.effect("returns the metadata of a page and strips the fragment before fetching", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { fetcher, requested } = scripted(() => Effect.succeed(page()));
        const service = yield* previewWith(fetcher);
        assert.deepEqual(yield* preview(service, "https://example.com/a?b=1#frag"), {
          status: "ok",
          title: "Hello",
        });
        assert.deepEqual(requested, ["https://example.com/a?b=1"]);
      }),
    ),
  );

  it.effect("refuses addresses that are not plain http or https, with credentials or a port", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { fetcher, requested } = scripted(() => Effect.succeed(page()));
        const service = yield* previewWith(fetcher);
        for (const url of [
          "javascript:alert(1)",
          "ftp://example.com/",
          "https://user:pass@example.com/",
          "https://user@example.com/",
          "http://example.com:8080/",
          "not a url",
          "",
        ]) {
          assert.deepEqual(yield* preview(service, url), {
            status: "unavailable",
            reason: "invalid_url",
          });
        }
        assert.isOk(yield* preview(service, "http://example.com:80/"));
        assert.deepEqual(requested, ["http://example.com/"]);
      }),
    ),
  );

  it.effect("follows at most three redirects and checks every Location again", () =>
    fixture(() =>
      Effect.gen(function* () {
        const chain = (count: number) =>
          scripted((url) =>
            Effect.succeed(
              url.pathname === `/${count}`
                ? page()
                : redirect(`/${Number(url.pathname.slice(1)) + 1}`),
            ),
          );
        const three = chain(3);
        assert.deepEqual(
          yield* preview(yield* previewWith(three.fetcher), "https://example.com/0"),
          { status: "ok", title: "Hello" },
        );
        assert.equal(three.requested.length, 4);
        const four = chain(4);
        assert.deepEqual(
          yield* preview(yield* previewWith(four.fetcher), "https://example.com/0"),
          { status: "unavailable", reason: "failed" },
        );
        for (const location of [
          "ftp://example.com/",
          "http://example.com:8080/",
          "https://u:p@example.com/",
        ]) {
          const sent = scripted(() => Effect.succeed(redirect(location)));
          assert.deepEqual(
            yield* preview(yield* previewWith(sent.fetcher), "https://example.com/"),
            { status: "unavailable", reason: "blocked" },
          );
          assert.equal(sent.requested.length, 1);
        }
      }),
    ),
  );

  it.effect("classifies failed, non-HTML and oversized answers", () =>
    fixture(() =>
      Effect.gen(function* () {
        const outcome = (hop: BookmarkHop) =>
          previewWith(scripted(() => Effect.succeed(hop)).fetcher).pipe(
            Effect.flatMap((service) => preview(service, "https://example.com/")),
          );
        assert.deepEqual(yield* outcome({ ...page(), status: 404 }), {
          status: "unavailable",
          reason: "failed",
        });
        assert.deepEqual(yield* outcome({ ...page(), contentType: "application/pdf" }), {
          status: "unavailable",
          reason: "not_html",
        });
        assert.deepEqual(yield* outcome({ ...page(), contentType: undefined }), {
          status: "unavailable",
          reason: "not_html",
        });
        assert.deepEqual(yield* outcome({ ...page(), capped: true }), {
          status: "unavailable",
          reason: "too_large",
        });
        assert.deepEqual(yield* outcome({ _tag: "failed" }), {
          status: "unavailable",
          reason: "failed",
        });
        assert.deepEqual(yield* outcome({ ...page(new Uint8Array(0)) }), { status: "ok" });
      }),
    ),
  );

  it.effect("answers busy after 30 previews in a minute and again after the window passes", () =>
    fixture(() =>
      Effect.gen(function* () {
        const service = yield* previewWith(scripted(() => Effect.succeed(page())).fetcher);
        for (let count = 0; count < 30; count++) {
          assert.equal((yield* preview(service, "https://example.com/")).status, "ok");
        }
        assert.deepEqual(yield* preview(service, "https://example.com/"), {
          status: "unavailable",
          reason: "busy",
        });
        yield* TestClock.adjust("61 seconds");
        assert.equal((yield* preview(service, "https://example.com/")).status, "ok");
      }),
    ),
  );

  it.effect("gives up after five seconds", () =>
    fixture(() =>
      Effect.gen(function* () {
        const service = yield* previewWith(scripted(() => Effect.never).fetcher);
        const running = yield* Effect.forkChild(preview(service, "https://example.com/"));
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(yield* Fiber.join(running), { status: "unavailable", reason: "timeout" });
      }),
    ),
  );

  it.effect("fails like every Spaces call when Spaces is off or the environment differs", () =>
    fixture(
      () =>
        Effect.gen(function* () {
          const { fetcher, requested } = scripted(() => Effect.succeed(page()));
          const service = yield* previewWith(fetcher);
          assert.equal(
            (yield* Effect.flip(preview(service, "https://example.com/")))._tag,
            "SpacesDisabledError",
          );
          assert.deepEqual(requested, []);
        }),
      false,
    ),
  );

  it.effect("refuses another environment", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { fetcher, requested } = scripted(() => Effect.succeed(page()));
        const service = yield* previewWith(fetcher);
        const failure = yield* Effect.flip(
          service.preview({
            ...env,
            environmentId: EnvironmentId.make("another"),
            url: "https://example.com/",
          }),
        );
        assert.equal(failure._tag, "SpaceEnvironmentMismatchError");
        assert.deepEqual(requested, []);
      }),
    ),
  );

  it.effect("blocks hosts that resolve to a private address, literals and redirects into one", () =>
    fixture(() =>
      Effect.gen(function* () {
        const seen: Array<{
          readonly url: string;
          readonly headers: Readonly<Record<string, string>>;
        }> = [];
        const fetcher = makeFetcher(
          respond(
            {
              "https://public.example/": () => html("<title>Public</title>"),
              "https://redirects.example/": () =>
                new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } }),
            },
            seen,
          ),
          resolving({
            "public.example": ["93.184.216.34"],
            "redirects.example": ["93.184.216.34"],
            "private.example": ["10.0.0.1"],
            "loopback.example": ["127.0.0.1"],
            "v6loopback.example": ["::1"],
            "metadata.example": ["169.254.169.254"],
            "ula.example": ["fd00::1"],
            "mixed.example": ["93.184.216.34", "10.0.0.1"],
            "empty.example": [],
          }),
        );
        const service = yield* previewWith(fetcher);
        for (const host of [
          "private.example",
          "loopback.example",
          "v6loopback.example",
          "metadata.example",
          "ula.example",
          "mixed.example",
          "127.0.0.1",
          "[::1]",
          "169.254.169.254",
          "[fd00::1]",
          "2130706433",
        ]) {
          assert.deepEqual(yield* preview(service, `https://${host}/`), {
            status: "unavailable",
            reason: "blocked",
          });
        }
        assert.deepEqual(yield* preview(service, "https://empty.example/"), {
          status: "unavailable",
          reason: "failed",
        });
        assert.deepEqual(yield* preview(service, "https://nowhere.example/"), {
          status: "unavailable",
          reason: "failed",
        });
        assert.deepEqual(seen, []);
        assert.deepEqual(yield* preview(service, "https://redirects.example/"), {
          status: "unavailable",
          reason: "blocked",
        });
        assert.deepEqual(yield* preview(service, "https://public.example/"), {
          status: "ok",
          title: "Public",
        });
        assert.deepEqual(
          seen.map((request) => request.url),
          ["https://redirects.example/", "https://public.example/"],
        );
        const sent = seen[1]!.headers;
        assert.equal(sent["accept"], "text/html");
        assert.equal(sent["user-agent"], "T2CodeBookmark/1");
        assert.deepEqual(
          Object.keys(sent).filter((name) => !["accept", "user-agent"].includes(name)),
          [],
        );
      }),
    ),
  );

  it.effect("reads a body only up to the end of its head or the byte cap", () =>
    fixture(() =>
      Effect.gen(function* () {
        let pulled = 0;
        const chunk = (text: string) => new TextEncoder().encode(text);
        const streaming = (chunks: ReadonlyArray<Uint8Array>) => () => {
          let next = 0;
          return new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                pulled++;
                const part = chunks[next++];
                if (part === undefined) controller.close();
                else controller.enqueue(part);
              },
            }),
            { headers: { "content-type": "text/html" } },
          );
        };
        const filler = new Uint8Array(64 * 1024).fill(97);
        const fetcher = makeFetcher(
          respond({
            "https://short.example/": streaming([
              chunk("<head><title>Short</title></he"),
              chunk("ad><body>"),
              ...Array.from({ length: 50 }, () => filler),
            ]),
            "https://huge.example/": streaming(Array.from({ length: 40 }, () => filler)),
            "https://nohead.example/": streaming([chunk("<title>Done</title>")]),
          }),
          resolving({
            "short.example": ["93.184.216.34"],
            "huge.example": ["93.184.216.34"],
            "nohead.example": ["93.184.216.34"],
          }),
        );
        const service = yield* previewWith(fetcher);
        assert.deepEqual(yield* preview(service, "https://short.example/"), {
          status: "ok",
          title: "Short",
        });
        assert.isBelow(pulled, 5);
        pulled = 0;
        assert.deepEqual(yield* preview(service, "https://huge.example/"), {
          status: "unavailable",
          reason: "too_large",
        });
        assert.isAtMost(pulled, BOOKMARK_BODY_MAX_BYTES / filler.byteLength + 2);
        assert.deepEqual(yield* preview(service, "https://nohead.example/"), {
          status: "ok",
          title: "Done",
        });
      }),
    ),
  );
});
