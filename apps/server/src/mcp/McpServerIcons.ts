/**
 * MCP server icons for Settings → Tools, sent as data URLs so clients load no arbitrary hosts. A
 * server T3 is signed in to is asked for the icon it advertises (`serverInfo.icons`, over
 * `effect/ai`'s McpClient); otherwise, or failing that, the configured address's favicon.
 */
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
import { extractPng } from "@t3tools/shared/png";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpClient, McpProtocol } from "effect/ai";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { parse } from "tldts";

import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";

/** Kept small: every icon travels with each listing. */
const MAX_ICON_BYTES = 24 * 1024;
const MAX_ICO_DOWNLOAD_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 2;
const LOOKUP_TIMEOUT = "4 seconds";
/** Each advertised address is a request; a long list isn't walked to its end. */
const MAX_ADVERTISED_ICONS = 5;
const FOUND_TTL_MS = 6 * 60 * 60_000;
const MISSING_TTL_MS = 10 * 60_000;

// An ICO can bundle large raw bitmaps alongside a small, independently usable PNG.
function embeddedIconPng(bytes: Uint8Array) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 6 || data.getUint16(0, true) !== 0 || data.getUint16(2, true) !== 1) {
    return undefined;
  }
  const count = data.getUint16(4, true);
  const directoryEnd = 6 + count * 16;
  if (count > 256 || directoryEnd > bytes.length) return undefined;
  for (let entry = 6; entry < directoryEnd; entry += 16) {
    const size = data.getUint32(entry + 8, true);
    const offset = data.getUint32(entry + 12, true);
    if (size > MAX_ICON_BYTES || offset < directoryEnd || offset + size > bytes.length) continue;
    if (bytes[offset] !== 0x89) continue;
    const png = extractPng(bytes.subarray(offset, offset + size));
    if (png?.length !== size) continue;
    const dimensions = readImageDimensions(png);
    if (dimensions && dimensions.width <= 256 && dimensions.height <= 256) return png;
  }
  return undefined;
}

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
 * The server's own address, port included, then its registrable domain on the default port
 * (for `example.com:8443` too): `mcp.axiom.co` falls back to `axiom.co`, never a suffix such as
 * `co.uk` or `vercel.app`, and a name under no listed suffix, like `app.localhost`, has none.
 */
export function faviconCandidates(url: URL): ReadonlyArray<string> {
  const own = `${url.protocol}//${url.host}/favicon.ico`;
  const { domain, isIcann, isPrivate } = parse(url.hostname, { allowPrivateDomains: true });
  const fallback =
    domain === null || !(isIcann || isPrivate)
      ? undefined
      : `${url.protocol}//${domain}/favicon.ico`;
  return fallback === undefined || fallback === own ? [own] : [own, fallback];
}

/**
 * Where a redirect may go: only within the origin it came from. Another site's name can resolve to
 * a private address, so an icon behind a cross-site redirect is simply not shown.
 */
export function redirectAllowed(from: URL, to: URL): boolean {
  return to.origin === from.origin;
}

export class McpServerIcons extends Context.Service<
  McpServerIcons,
  {
    /**
     * A data URL for the server at this address, or undefined when it shows none. `headers` are
     * the ones an MCP request to it carries once signed in, T3's token included: with them, the
     * icon it advertises comes first.
     */
    readonly iconFor: (
      url: string,
      headers?: Readonly<Record<string, string>>,
    ) => Effect.Effect<string | undefined>;
  }
>()("t3/mcp/McpServerIcons") {}

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const cache = new Map<string, { readonly at: number; readonly icon: string | undefined }>();

  const get = (url: string, headers?: Readonly<Record<string, string>>) =>
    http.execute(HttpClientRequest.get(url, headers === undefined ? {} : { headers })).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    );

  /** An image at this address as a data URL; anything else, or too large, is none. */
  /** `headers` go only with requests to the address's own origin, which redirects keep to. */
  const image = Effect.fn("McpServerIcons.image")(function* (
    address: string,
    headers?: Readonly<Record<string, string>>,
  ) {
    let url = new URL(address);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = yield* get(url.toString(), headers);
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
      const mime = untypedIco ? "image/x-icon" : type;
      const ico =
        mime === "image/x-icon" || mime === "image/vnd.microsoft.icon" || mime === "image/ico";
      const bytes = yield* readCapped(
        response.stream,
        ico ? MAX_ICO_DOWNLOAD_BYTES : MAX_ICON_BYTES,
      );
      if (bytes === undefined || bytes.byteLength === 0) return undefined;
      if (bytes.byteLength > MAX_ICON_BYTES) {
        const png = embeddedIconPng(bytes);
        return png === undefined ? undefined : `data:image/png;base64,${Base64.encode(png)}`;
      }
      return `data:${mime};base64,${Base64.encode(bytes)}`;
    }
    return undefined;
  });

  /** The icons `initialize` advertises, in its order, from a session that closes as soon as it's read. */
  const advertised = Effect.fn("McpServerIcons.advertised")(
    function* (url: URL, headers: Readonly<Record<string, string>>) {
      const client = yield* McpClient.make({ name: "t3-code", version: "1.0.0" }).pipe(
        Effect.provideServiceEffect(
          McpClient.Transport,
          McpClient.http({ url, protocol: McpProtocol.v2025_11_25, headers }),
        ),
      );
      return (client.serverInfo?.icons ?? [])
        .slice(0, MAX_ADVERTISED_ICONS)
        .map((icon) => icon.src);
    },
    Effect.scoped,
    Effect.provideService(HttpClient.HttpClient, http),
    // The address and token are the user's; neither goes into traces.
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );

  /**
   * An advertised icon T3 may fetch: inline data, or an address on the server's own origin. One
   * elsewhere could name a private address behind a public host, so it isn't followed.
   */
  const advertisedImage = (
    server: URL,
    source: string,
    headers: Readonly<Record<string, string>>,
  ) => {
    if (source.startsWith("data:image/")) {
      return Effect.succeed(source.length <= (MAX_ICON_BYTES * 4) / 3 + 64 ? source : undefined);
    }
    const address = URL.canParse(source, server.href) ? new URL(source, server.href) : undefined;
    return address !== undefined && address.origin === server.origin
      ? image(address.href, headers).pipe(Effect.orElseSucceed(() => undefined))
      : Effect.undefined;
  };

  const favicon = Effect.fn("McpServerIcons.favicon")(function* (destination: URL) {
    for (const candidate of faviconCandidates(destination)) {
      const icon = yield* image(candidate).pipe(Effect.orElseSucceed(() => undefined));
      if (icon !== undefined) return icon;
    }
    return undefined;
  });

  const lookUp = Effect.fn("McpServerIcons.lookUp")(function* (
    destination: URL,
    headers: Readonly<Record<string, string>> | undefined,
  ) {
    let fallback: string | undefined;
    const icon = Effect.gen(function* () {
      if (headers === undefined) return yield* favicon(destination);
      const [first, ...later] = yield* advertised(destination, headers);
      const icon =
        first === undefined ? undefined : yield* advertisedImage(destination, first, headers);
      if (icon !== undefined) return icon;
      // The favicon starts once the first advertised icon is out, as it does when there is no
      // other: the later ones come first, but one that stalls must not cost the favicon.
      const fallbackFiber = yield* Effect.forkChild(
        favicon(destination).pipe(Effect.tap((found) => Effect.sync(() => (fallback = found)))),
      );
      for (const source of later) {
        const icon = yield* advertisedImage(destination, source, headers);
        if (icon !== undefined) {
          yield* Fiber.interrupt(fallbackFiber);
          return icon;
        }
      }
      return yield* Fiber.join(fallbackFiber);
    });
    // The whole lookup, body reads included: a server that stalls gets no icon, not a hung list.
    return yield* icon.pipe(
      Effect.timeoutOrElse({
        duration: LOOKUP_TIMEOUT,
        orElse: () => Effect.sync(() => fallback),
      }),
    );
  });

  const iconFor = Effect.fn("McpServerIcons.iconFor")(function* (
    url: string,
    headers?: Readonly<Record<string, string>>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    // Signed in or not finds a different icon, so each has its own entry.
    const key = `${headers === undefined ? "public" : "signed-in"}\n${url}`;
    const cached = cache.get(key);
    if (
      cached !== undefined &&
      now - cached.at < (cached.icon === undefined ? MISSING_TTL_MS : FOUND_TTL_MS)
    ) {
      return cached.icon;
    }
    // Only addresses T3 would contact for the server itself.
    const destination = parseCredentialDestination(url);
    if (destination === undefined) return undefined;
    const icon = yield* lookUp(destination, headers);
    cache.set(key, { at: now, icon });
    return icon;
  });

  return McpServerIcons.of({ iconFor });
});

export const layer = Layer.effect(McpServerIcons, make);
