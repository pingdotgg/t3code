import * as NodeDns from "node:dns";
import * as NodeNet from "node:net";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { guardedLookup, isGloballyRoutable, resolveAll } from "../../net/publicAddress.ts";
import { isHtmlContentType } from "./bookmarkMetadata.ts";

export const BOOKMARK_BODY_MAX_BYTES = 512 * 1024;
const USER_AGENT = "T2CodeBookmark/1";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const HEAD_END = "</head";

export type BookmarkHop =
  | { readonly _tag: "blocked" }
  | { readonly _tag: "failed" }
  | { readonly _tag: "redirect"; readonly location: string }
  | {
      readonly _tag: "response";
      readonly status: number;
      readonly contentType: string | undefined;
      /** The start of an HTML body, up to the end of its head; empty for any other response. */
      readonly bytes: Uint8Array;
      /** The body passed the byte cap before its head ended. */
      readonly capped: boolean;
    };

export class SpaceBookmarkFetcher extends Context.Service<
  SpaceBookmarkFetcher,
  {
    /** One request with no redirect followed; the address is checked before and again as the socket connects. */
    readonly fetchOnce: (url: URL) => Effect.Effect<BookmarkHop>;
  }
>()("t2/spaces/bookmarks/BookmarkFetcher/SpaceBookmarkFetcher") {}

const latin1 = new TextDecoder("latin1");

/** Reads an HTML body only as far as the end of its head, or the cap; the connection is dropped after. */
const readHead = <E>(body: Stream.Stream<Uint8Array, E>) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    let capped = false;
    let tail = "";
    return body.pipe(
      Stream.takeWhile((chunk) => {
        const room = BOOKMARK_BODY_MAX_BYTES - size;
        const piece = chunk.subarray(0, Math.max(room, 0));
        chunks.push(piece);
        size += piece.byteLength;
        const text = tail + latin1.decode(piece).toLowerCase();
        if (text.includes(HEAD_END)) return false;
        capped = chunk.byteLength > room;
        tail = text.slice(-HEAD_END.length);
        return !capped;
      }),
      Stream.runDrain,
      Effect.map(() => {
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return { bytes, capped };
      }),
    );
  });

const hostOf = (url: URL) => url.hostname.replace(/^\[(.*)\]$/, "$1");

type Resolve = (host: string) => Effect.Effect<ReadonlyArray<NodeDns.LookupAddress>, Error>;

export const makeFetcher = (client: HttpClient.HttpClient, resolve: Resolve = resolveAll) => {
  const publicAddress = Effect.fn("SpaceBookmarkFetcher.publicAddress")(function* (url: URL) {
    const host = hostOf(url);
    const addresses =
      NodeNet.isIP(host) !== 0
        ? [host]
        : (yield* resolve(host)).map((resolved) => resolved.address);
    if (addresses.length === 0) return "failed" as const;
    return addresses.every(isGloballyRoutable) ? ("public" as const) : ("blocked" as const);
  });

  const fetchOnce = Effect.fn("SpaceBookmarkFetcher.fetchOnce")(
    function* (url: URL) {
      const verdict = yield* publicAddress(url);
      if (verdict !== "public") return { _tag: verdict } satisfies BookmarkHop;
      const response = yield* HttpClient.withScope(client)
        .execute(
          HttpClientRequest.get(url.toString()).pipe(
            HttpClientRequest.setHeaders({ Accept: "text/html", "User-Agent": USER_AGENT }),
          ),
        )
        .pipe(
          // A third-party site must not get a trace header, and spans would record the url.
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        );
      const location = response.headers["location"];
      if (REDIRECT_STATUSES.has(response.status) && location !== undefined) {
        return { _tag: "redirect", location } satisfies BookmarkHop;
      }
      const contentType = response.headers["content-type"];
      const readable =
        response.status >= 200 && response.status < 300 && isHtmlContentType(contentType);
      const { bytes, capped } = readable
        ? yield* readHead(response.stream)
        : { bytes: new Uint8Array(0), capped: false };
      return {
        _tag: "response",
        status: response.status,
        contentType,
        bytes,
        capped,
      } satisfies BookmarkHop;
    },
    Effect.scoped,
    Effect.orElseSucceed(() => ({ _tag: "failed" }) satisfies BookmarkHop),
  );
  return SpaceBookmarkFetcher.of({ fetchOnce });
};

const layerWith = (resolve?: Resolve) =>
  Layer.effect(
    SpaceBookmarkFetcher,
    Effect.gen(function* () {
      return makeFetcher(yield* HttpClient.HttpClient, resolve);
    }),
  );

/** Connects through a lookup that refuses non-public addresses; the Undici client is avoided for single executables. */
export const layer = layerWith().pipe(
  Layer.provide(NodeHttpClient.layerNodeHttpOptions({ lookup: guardedLookup(new Set()) })),
);
