/**
 * Fetches pages and pictures for link previews. Anyone in a conversation chooses the URL, so it is
 * hostile input: http(s) only, public addresses only, and the address checked is the one connected
 * to, on every redirect. A request carries nothing about the reader but this server's address.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import type { PingLinkPreviewImageMime } from "@t3tools/contracts/pingContent";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as McpWebhookTransport from "../../mcp/McpWebhookTransport.ts";
import { isHeadComplete } from "./PingLinkPreviewsHead.ts";

const MAX_REDIRECTS = 4;
/** Some sites put a lot of script before their metadata. */
export const MAX_PAGE_BYTES = 1024 * 1024;
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
/** All of it: every redirect's lookup, connection and answer, and the body. */
const TIMEOUT = "10 seconds";
/** Azure's metadata and DNS address; the other clouds' are in ranges that aren't public. */
const AZURE_METADATA = "168.63.129.16";

const IMAGE_MIMES: ReadonlyArray<string> = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
] satisfies ReadonlyArray<PingLinkPreviewImageMime>;
const isImageMime = (mime: string | null): mime is PingLinkPreviewImageMime =>
  mime !== null && IMAGE_MIMES.includes(mime);

export interface FetchedPage {
  /** Where the redirects ended. */
  readonly url: URL;
  readonly contentType: string;
  readonly bytes: Uint8Array;
}

export interface FetchedImage {
  readonly mime: PingLinkPreviewImageMime;
  readonly bytes: Uint8Array;
}

/** Reads until `limit` bytes or until `isDone`; the rest of the body is never downloaded. */
const readUntil = <E>(
  body: Stream.Stream<Uint8Array, E>,
  limit: number,
  isDone: (chunk: Uint8Array) => boolean,
) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    return body.pipe(
      Stream.takeWhile((chunk) => {
        chunks.push(chunk);
        size += chunk.byteLength;
        return size <= limit && !isDone(chunk);
      }),
      Stream.runDrain,
      Effect.map(() => ({ bytes: new Uint8Array(Buffer.concat(chunks)), isOver: size > limit })),
    );
  });

/** `allowedHosts` are reached although they are private: only a test has any. */
export const makeLinkFetcher = Effect.fn("PingLinkPreviews.makeLinkFetcher")(function* (
  allowedHosts: ReadonlyArray<string>,
) {
  const networkInterfaces = yield* HostProcess.NetworkInterfaces;
  // This computer may listen on a public address of its own, behind a firewall to everyone else.
  const isPublic = (address: string) =>
    McpWebhookTransport.isGloballyRoutable(address) &&
    address !== AZURE_METADATA &&
    !Object.values(networkInterfaces())
      .flat()
      .some((own) => own?.address === address);
  const transport = McpWebhookTransport.make(allowedHosts, isPublic);
  const services = yield* Layer.build(transport.layerClient);
  // A response nobody finishes reading ends with its scope.
  const http = Context.get(services, HttpClient.HttpClient).pipe(HttpClient.withScope);

  /** Follows redirects to the answer and reads it; null when any step isn't allowed. */
  const follow = Effect.fn("PingLinkPreviews.follow")(function* <A, E>(
    address: string,
    accept: string,
    read: (
      url: URL,
      headers: Readonly<Record<string, string | undefined>>,
      body: HttpClientResponse.HttpClientResponse["stream"],
    ) => Effect.Effect<A | null, E>,
  ) {
    let url = new URL(address);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (url.protocol !== "http:" && url.protocol !== "https:") return null;
      if (url.username !== "" || url.password !== "") return null;
      url.hash = "";
      yield* transport.check(url);
      const at = url;
      const step = yield* http
        .execute(
          HttpClientRequest.get(at, {
            headers: {
              accept,
              // Compressed bodies could unpack to any size.
              "accept-encoding": "identity",
              "user-agent": "Mozilla/5.0 (compatible; LinkPreview/1.0)",
            },
          }),
        )
        .pipe(
          Effect.flatMap(
            (
              response,
            ): Effect.Effect<{ readonly next: URL | null } | { readonly found: A | null }, E> => {
              const { status, headers } = response;
              if (status >= 300 && status < 400) {
                const { location } = headers;
                const isUrl = location !== undefined && URL.canParse(location, at.href);
                return Effect.succeed({ next: isUrl ? new URL(location, at) : null });
              }
              const encoding = headers["content-encoding"]?.trim().toLowerCase() ?? "identity";
              return status === 200 && encoding === "identity"
                ? read(at, headers, response.stream).pipe(Effect.map((found) => ({ found })))
                : Effect.succeed({ found: null });
            },
          ),
          Effect.scoped,
        );
      if ("found" in step) return step.found;
      if (step.next === null) return null;
      url = step.next;
    }
    return null;
  });

  const bounded = <A, E>(fetching: Effect.Effect<A | null, E>): Effect.Effect<A | null> =>
    fetching.pipe(
      Effect.timeout(TIMEOUT),
      Effect.orElseSucceed(() => null),
      // What people link to stays out of traces, and no trace header goes to the site.
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    );

  const page = (address: string) =>
    bounded(
      follow(address, "text/html,application/xhtml+xml", (url, headers, body) => {
        const contentType = headers["content-type"] ?? "";
        const type = contentType.split(";")[0]!.trim().toLowerCase();
        return type === "text/html" || type === "application/xhtml+xml"
          ? readUntil(body, MAX_PAGE_BYTES, isHeadComplete()).pipe(
              Effect.map(({ bytes }) => ({ url, contentType, bytes })),
            )
          : Effect.succeed(null);
      }),
    );

  const image = (address: string) =>
    bounded(
      follow(address, IMAGE_MIMES.join(","), (_url, headers, body) =>
        Number(headers["content-length"] ?? 0) > MAX_IMAGE_BYTES
          ? Effect.succeed(null)
          : readUntil(body, MAX_IMAGE_BYTES, () => false).pipe(
              Effect.map(({ bytes, isOver }) => {
                // The bytes decide the type, whatever the site calls it, so SVG never passes.
                const mime = imageMimeTypeFromBytes(bytes);
                return !isOver && isImageMime(mime) ? { mime, bytes } : null;
              }),
            ),
      ),
    );

  return { page, image };
});
