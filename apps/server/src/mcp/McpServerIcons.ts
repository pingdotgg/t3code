/**
 * MCP server icons for Settings → Tools: the configured address's favicon, sent as a data URL so
 * clients load no arbitrary hosts. Not the `initialize` icon: most servers withhold it until a
 * sign-in, and following a URL the server picks could aim requests at private addresses.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { getDomain } from "tldts";

import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";

/** Kept small: every icon travels with each listing. */
const MAX_ICON_BYTES = 24 * 1024;
const MAX_REDIRECTS = 2;
const LOOKUP_TIMEOUT = "4 seconds";
const FOUND_TTL_MS = 6 * 60 * 60_000;
const MISSING_TTL_MS = 10 * 60_000;

/** Reads at most `limit` bytes; undefined past it. */
const readCapped = <E>(body: Stream.Stream<Uint8Array, E>, limit: number) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    return body.pipe(
      Stream.takeWhile((chunk) => {
        size += chunk.byteLength;
        if (size <= limit) chunks.push(chunk);
        return size <= limit;
      }),
      Stream.runDrain,
      Effect.map(() => {
        if (size > limit) return undefined;
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return bytes;
      }),
    );
  });

/**
 * The server's own address, port included, then its registrable domain on the default port:
 * `mcp.axiom.co` serves no favicon, `axiom.co` does, and `mcp.example.co.uk` falls back to
 * `example.co.uk`, never `co.uk`.
 */
export function faviconCandidates(url: URL): ReadonlyArray<string> {
  const own = `${url.protocol}//${url.host}/favicon.ico`;
  const domain = getDomain(url.hostname);
  return domain === null || domain === url.hostname
    ? [own]
    : [own, `${url.protocol}//${domain}/favicon.ico`];
}

/** A host named only by address, or the local machine's own name. */
const addressedHost = (host: string) =>
  host === "localhost" ||
  host.endsWith(".localhost") ||
  host.startsWith("[") ||
  /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);

/**
 * Where a redirect may go: the same origin it came from (a local server's own), or another HTTPS
 * site by name, never an address or localhost, where private services listen.
 */
export function redirectAllowed(from: URL, to: URL): boolean {
  if (to.origin === from.origin) return true;
  return to.protocol === "https:" && !addressedHost(to.hostname);
}

export class McpServerIcons extends Context.Service<
  McpServerIcons,
  {
    /** A data URL for the server at this address, or undefined when it shows none. */
    readonly iconFor: (url: string) => Effect.Effect<string | undefined>;
  }
>()("t3/mcp/McpServerIcons") {}

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const cache = new Map<string, { readonly at: number; readonly icon: string | undefined }>();

  const get = (url: string) =>
    http.execute(HttpClientRequest.get(url)).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    );

  /** An image at this address as a data URL; anything else, or too large, is none. */
  const image = Effect.fn("McpServerIcons.image")(function* (address: string) {
    let url = new URL(address);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = yield* get(url.toString());
      // A response not read for its icon is cancelled, so its connection doesn't stay open.
      const discard = readCapped(response.stream, 0).pipe(Effect.ignore);
      const location = response.headers.location;
      if (response.status >= 300 && response.status < 400 && location !== undefined) {
        yield* discard;
        const next = URL.canParse(location, url.href) ? new URL(location, url.href) : undefined;
        if (next === undefined || !redirectAllowed(url, next)) return undefined;
        url = next;
        continue;
      }
      // Media types are case-insensitive: `Image/PNG` is an image too.
      const type =
        (response.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      // The `.ico` name stands in for a type only when the server names none of its own.
      const untypedIco =
        url.pathname.endsWith(".ico") && (type === "" || type === "application/octet-stream");
      if (response.status !== 200 || !(type.startsWith("image/") || untypedIco)) {
        yield* discard;
        return undefined;
      }
      const bytes = yield* readCapped(response.stream, MAX_ICON_BYTES);
      if (bytes === undefined || bytes.byteLength === 0) return undefined;
      const mime = type.startsWith("image/") ? type : "image/x-icon";
      return `data:${mime};base64,${Base64.encode(bytes)}`;
    }
    return undefined;
  });

  const lookUp = Effect.fn("McpServerIcons.lookUp")(
    function* (destination: URL) {
      for (const candidate of faviconCandidates(destination)) {
        const icon = yield* image(candidate).pipe(Effect.orElseSucceed(() => undefined));
        if (icon !== undefined) return icon;
      }
      return undefined;
    },
    // The whole lookup, body reads included: a server that stalls gets no icon, not a hung list.
    Effect.timeout(LOOKUP_TIMEOUT),
    Effect.orElseSucceed(() => undefined),
  );

  const iconFor = Effect.fn("McpServerIcons.iconFor")(function* (url: string) {
    const now = yield* Clock.currentTimeMillis;
    const cached = cache.get(url);
    if (
      cached !== undefined &&
      now - cached.at < (cached.icon === undefined ? MISSING_TTL_MS : FOUND_TTL_MS)
    ) {
      return cached.icon;
    }
    // Only addresses T3 would contact for the server itself.
    const destination = parseCredentialDestination(url);
    if (destination === undefined) return undefined;
    const icon = yield* lookUp(destination);
    cache.set(url, { at: now, icon });
    return icon;
  });

  return McpServerIcons.of({ iconFor });
});

export const layer = Layer.effect(McpServerIcons, make).pipe(Layer.provide(FetchHttpClient.layer));
