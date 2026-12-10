import type * as C from "@t2code/contracts/spaces";
import { isSpaceBookmarkUrl } from "@t2code/contracts/spaces";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import { makeRateLimiter } from "../sharedDatabases/FormRateLimit.ts";
import * as SpacesService from "../SpacesService.ts";
import { SpaceBookmarkFetcher } from "./BookmarkFetcher.ts";
import { isHtmlContentType, parseBookmarkMetadata } from "./bookmarkMetadata.ts";

const MAX_REDIRECTS = 3;
const MAX_IN_FLIGHT = 4;
const PREVIEW_TIMEOUT = "5 seconds";
const ALLOWED_PORTS = new Set(["", "80", "443"]);

type Unavailable = Extract<C.SpaceBookmarkPreviewResult, { readonly status: "unavailable" }>;
const unavailable = (reason: Unavailable["reason"]) => ({ status: "unavailable", reason }) as const;

/** The address to fetch, or null unless it is http(s) on a default port without credentials. */
const fetchable = (raw: string, base?: URL) => {
  if (base === undefined && !isSpaceBookmarkUrl(raw)) return null;
  try {
    const url = new URL(raw, base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username !== "" || url.password !== "" || !ALLOWED_PORTS.has(url.port)) return null;
    url.hash = "";
    return url;
  } catch {
    return null;
  }
};

export class SpaceBookmarkService extends Context.Service<
  SpaceBookmarkService,
  {
    /** Title, description and site name of a page, read by the server so a client never fetches it; nothing is stored. */
    readonly preview: (
      input: C.SpaceBookmarkPreviewInput,
    ) => Effect.Effect<C.SpaceBookmarkPreviewResult, C.SpaceServiceError>;
  }
>()("t2/spaces/bookmarks/SpaceBookmarkService") {}

export const make = Effect.gen(function* () {
  const spaces = yield* SpacesService.SpacesService;
  const fetcher = yield* SpaceBookmarkFetcher;
  const permits = yield* Semaphore.make(MAX_IN_FLIGHT);
  const limiter = makeRateLimiter([
    { ms: 60_000, max: 30 },
    { ms: 3_600_000, max: 300 },
  ]);

  const crawl = Effect.fn("SpaceBookmarkService.crawl")(function* (start: URL) {
    let current = start;
    for (let redirects = 0; ; redirects++) {
      const hop = yield* fetcher.fetchOnce(current);
      if (hop._tag === "blocked" || hop._tag === "failed") return unavailable(hop._tag);
      if (hop._tag === "redirect") {
        if (redirects >= MAX_REDIRECTS) return unavailable("failed");
        const next = fetchable(hop.location, current);
        if (next === null) return unavailable("blocked");
        current = next;
        continue;
      }
      if (hop.status < 200 || hop.status >= 300) return unavailable("failed");
      if (!isHtmlContentType(hop.contentType)) return unavailable("not_html");
      if (hop.capped) return unavailable("too_large");
      return { status: "ok", ...parseBookmarkMetadata(hop.bytes, hop.contentType) } as const;
    }
  });

  const preview = Effect.fn("SpaceBookmarkService.preview")(function* (
    input: C.SpaceBookmarkPreviewInput,
  ) {
    yield* spaces.checkAvailable(input.environmentId);
    const url = fetchable(input.url);
    if (url === null) return unavailable("invalid_url");
    if (!limiter.admit(input.environmentId, yield* Clock.currentTimeMillis)) {
      return unavailable("busy");
    }
    const result = yield* permits
      .withPermits(1)(crawl(url).pipe(Effect.timeoutOption(PREVIEW_TIMEOUT)))
      .pipe(Effect.map(Option.getOrElse(() => unavailable("timeout"))));
    return result;
  });

  return SpaceBookmarkService.of({ preview });
});

export const layer = Layer.effect(SpaceBookmarkService, make);
