/**
 * Icons for MCP servers reached by URL, for Settings → Tools: the icon the server advertises in
 * its `initialize` answer (MCP `serverInfo.icons`), else its site's favicon. Fetched here and sent
 * as small data URLs, so clients never load arbitrary hosts and remote ones still see them.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";

/** Kept small: every icon travels with each listing. */
const MAX_ICON_BYTES = 24 * 1024;
const MAX_INITIALIZE_BYTES = 256 * 1024;
const REQUEST_TIMEOUT = "3 seconds";
const FOUND_TTL_MS = 6 * 60 * 60_000;
const MISSING_TTL_MS = 10 * 60_000;

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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

/** The `serverInfo.icons[].src` of an initialize answer, sent as JSON or as one SSE event. */
export function advertisedIcon(body: string): string | undefined {
  const json = body.trimStart().startsWith("{")
    ? body
    : body
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice(5);
  const message = json === undefined ? Option.none() : decodeJson(json);
  if (Option.isNone(message) || !isRecord(message.value)) return undefined;
  const result = message.value.result;
  const info = isRecord(result) ? result.serverInfo : undefined;
  const icons = isRecord(info) && Array.isArray(info.icons) ? info.icons : [];
  for (const icon of icons) {
    if (isRecord(icon) && typeof icon.src === "string") return icon.src;
  }
  return undefined;
}

/** The host, then its parent domain: `mcp.axiom.co` serves no favicon, `axiom.co` does. */
export function faviconCandidates(url: URL): ReadonlyArray<string> {
  const labels = url.hostname.split(".");
  const hosts = [url.hostname, ...(labels.length > 2 ? [labels.slice(-2).join(".")] : [])];
  return hosts.map((host) => `${url.protocol}//${host}/favicon.ico`);
}

export class McpServerIcons extends Context.Service<
  McpServerIcons,
  {
    /** A data URL for the server at this address, or undefined when it shows none. */
    readonly iconFor: (url: string) => Effect.Effect<string | undefined>;
  }
>()("t3/mcp/McpServerIcons") {}

const make = Effect.gen(function* () {
  const http = (yield* HttpClient.HttpClient).pipe(
    HttpClient.transformResponse(Effect.provideService(HttpClient.TracerDisabledWhen, () => true)),
  );
  const cache = new Map<string, { readonly at: number; readonly icon: string | undefined }>();

  const execute = (request: HttpClientRequest.HttpClientRequest) =>
    http
      .execute(request)
      .pipe(
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.timeout(REQUEST_TIMEOUT),
      );

  /** An image as a data URL; anything else, or too large, is none. */
  const image = Effect.fn("McpServerIcons.image")(
    function* (url: string) {
      if (url.startsWith("data:image/")) {
        return url.length <= (MAX_ICON_BYTES * 4) / 3 + 64 ? url : undefined;
      }
      // Only addresses T3 would contact for the server itself.
      if (parseCredentialDestination(url) === undefined) return undefined;
      const response = yield* execute(HttpClientRequest.get(url));
      const type = (response.headers["content-type"] ?? "").split(";")[0]?.trim() ?? "";
      const ico = new URL(url).pathname.endsWith(".ico");
      if (response.status !== 200 || !(type.startsWith("image/") || ico)) return undefined;
      const bytes = yield* readCapped(response.stream, MAX_ICON_BYTES);
      if (bytes === undefined || bytes.byteLength === 0) return undefined;
      const mime = type.startsWith("image/") ? type : "image/x-icon";
      return `data:${mime};base64,${Base64.encode(bytes)}`;
    },
    Effect.timeout(REQUEST_TIMEOUT),
    Effect.orElseSucceed(() => undefined),
  );

  /** The icon `initialize` advertises; servers that want a sign-in first answer 401 instead. */
  const advertised = Effect.fn("McpServerIcons.advertised")(
    function* (url: string) {
      const response = yield* execute(
        HttpClientRequest.post(url).pipe(
          HttpClientRequest.setHeader("accept", "application/json, text/event-stream"),
          HttpClientRequest.bodyJsonUnsafe({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              clientInfo: { name: "t3-code", version: "0.0.0" },
            },
          }),
        ),
      );
      const session = response.headers["mcp-session-id"];
      const bytes =
        response.status === 200
          ? yield* readCapped(response.stream, MAX_INITIALIZE_BYTES)
          : undefined;
      // The session opened only to read the answer ends at once.
      if (session !== undefined) {
        yield* execute(
          HttpClientRequest.delete(url).pipe(
            HttpClientRequest.setHeader("mcp-session-id", session),
          ),
        ).pipe(Effect.ignore);
      }
      return bytes === undefined ? undefined : advertisedIcon(new TextDecoder().decode(bytes));
    },
    // Reading the answer is bounded too: an event stream that stays open is abandoned.
    Effect.timeout(REQUEST_TIMEOUT),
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
    const destination = parseCredentialDestination(url);
    if (destination === undefined) return undefined;
    const source = yield* advertised(url);
    let icon = source === undefined ? undefined : yield* image(new URL(source, url).toString());
    for (const candidate of icon === undefined ? faviconCandidates(destination) : []) {
      icon = yield* image(candidate);
      if (icon !== undefined) break;
    }
    cache.set(url, { at: now, icon });
    return icon;
  });

  return McpServerIcons.of({ iconFor });
});

export const layer = Layer.effect(McpServerIcons, make).pipe(Layer.provide(FetchHttpClient.layer));
