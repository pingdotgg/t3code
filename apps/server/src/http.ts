import * as NodeZlib from "node:zlib";

import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as Mime from "effect/http/Mime";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentHttpApi,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts";
import type { SignedExecutionEnvironmentDescriptor } from "@t3tools/contracts/openconnect";
import { isDevProxiedPath } from "@t3tools/shared/devProxy";
import { stableStringify } from "@t3tools/shared/relaySigning";
import {
  injectMcpAppCookieBootstrap,
  injectMcpAppDocumentBootstrap,
  injectMcpAppThemeBootstrap,
  MCP_APP_MAX_HTML_BYTES,
} from "@t3tools/shared/mcpApp";
import {
  FILE_PREVIEW_SCROLL_SCRIPT,
  HTML_RENDER_ESCAPE_SCRIPT,
  HTML_RENDER_FULLSCREEN_PARAM,
} from "@t3tools/shared/htmlRender";
import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import { mediaMimeTypeFromExtension } from "@t3tools/shared/mediaPreview";
import {
  DESKTOP_READINESS_CHALLENGE_MAX_LENGTH,
  DESKTOP_READINESS_CHALLENGE_PARAM,
  DESKTOP_READINESS_PROOF_PATH,
  desktopReadinessProof,
} from "@t3tools/shared/desktopReadinessProof";
import { decodeOtlpTraceRecords } from "@t3tools/shared/observability";
import * as HttpObservability from "@t3tools/shared/httpObservability";
import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { cast, pipe } from "effect/Function";
import {
  HttpBody,
  HttpClient,
  HttpClientResponse,
  HttpEffect,
  HttpMiddleware,
  HttpPlatform,
  HttpRouter,
  HttpServerResponse,
  HttpServerRequest,
  HttpServerRespondable,
} from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { OtlpTracer, OtlpSerialization } from "effect/observability";

import * as ServerConfig from "./config.ts";
import { ASSET_ROUTE_PREFIX, readMcpAppHtml, resolveAsset } from "./assets/AssetAccess.ts";
import { sourceControlMediaResponse } from "./assets/sourceControlMediaResponse.ts";
import { statMediaFile, streamMediaFile, type OpenMediaFile } from "./assets/MediaFile.ts";
import {
  ATTACHMENT_UPLOAD_ROUTE_PREFIX,
  storeAttachmentUpload,
  validateAttachmentUploadToken,
} from "./assets/AttachmentUpload.ts";
import * as BrowserTraceCollector from "./observability/BrowserTraceCollector.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import { getOrCreateEnvironmentKeyPairFromSecretStore } from "./cloud/environmentKeys.ts";
import { isDirectRouteRequest } from "./auth/utils.ts";
import { traceRelayRequest } from "./cloud/traceRelayRequest.ts";
import {
  annotateEnvironmentRequest,
  failEnvironmentScopeRequired,
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
} from "./auth/http.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import {
  browserApiCorsAllowedHeaders,
  browserApiCorsAllowedMethods,
  browserApiCorsExposedHeaders,
  DESKTOP_RENDERER_ORIGINS,
  MCP_HTTP_PATH,
} from "./httpCors.ts";
import { matchesConditionalHeaders, matchesIfNoneMatch, weakFileEtag } from "./httpConditional.ts";
import { allowLongUpload } from "./httpResponseErrorGuard.ts";
import { requestUrl } from "./requestUrl.ts";

const OTLP_TRACES_PROXY_PATH = "/api/observability/v1/traces";
const OTLP_TRACES_PROXY_MAX_BODY_BYTES = 4 * 1024 * 1024;
const OTLP_TRACES_PROXY_TIMEOUT = "5 seconds";
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "::1", "localhost"]);
const SVG_CONTENT_SECURITY_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
// Opaque origin blocks cookies, storage and API access while allowing scripts.
// Agent HTML can open without a click, so disallow blocking modals.
const HTML_CONTENT_SECURITY_POLICY =
  "sandbox allow-scripts allow-forms allow-popups allow-downloads";

const XML_DOCUMENT_MIME_TYPE_PATTERN = /(?:\/xml(?:$|-)|\+xml$)/i;
// Proxies may strip disposition; force document-capable downloads to octet-stream.
const DOWNLOAD_MIME_TYPE_PATTERN = /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/;
const isSafeDownloadMimeType = (mimeType: string): boolean =>
  DOWNLOAD_MIME_TYPE_PATTERN.test(mimeType) &&
  !/^text\/html$/i.test(mimeType.trim()) &&
  !XML_DOCUMENT_MIME_TYPE_PATTERN.test(mimeType.trim());

// The served type and its sandbox policy come from this one answer, so they cannot disagree.
const inlineAssetMimeType = (filePath: string, claimed: string | undefined): string => {
  const claimedType = claimed?.split(";", 1)[0]?.trim().toLowerCase();
  if (claimedType !== undefined && DOWNLOAD_MIME_TYPE_PATTERN.test(claimedType)) return claimedType;
  return (
    hostPreviewMimeTypeFromExtension(/\.[^./\\]+$/.exec(filePath)?.[0] ?? "") ??
    Option.getOrElse(Mime.getType(filePath), () => "application/octet-stream")
  );
};

export function downloadContentDisposition(fileName?: string): string {
  if (fileName === undefined) {
    return "attachment";
  }
  // toWellFormed: encodeURIComponent throws URIError on unpaired surrogates.
  const sanitized = fileName.toWellFormed().replace(/[\p{Cc}"\\]/gu, "_");
  // Some clients decode percent escapes in the legacy filename. Keep the literal name in filename*.
  const asciiFallback = sanitized.replace(/[^\u0020-\u007e]|%(?=[0-9a-f]{2})/gi, "_");
  const needsExtended = asciiFallback !== sanitized;
  const extendedName = encodeURIComponent(sanitized).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"${
    needsExtended ? `; filename*=UTF-8''${extendedName}` : ""
  }`;
}

export function assetResponseHeaders(
  filePath: string,
  options?: {
    readonly download?: boolean;
    readonly fileName?: string;
    readonly mimeType?: string;
  },
): Record<string, string> {
  const base = { "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" };
  if (options?.download) {
    return {
      ...base,
      "Content-Disposition": downloadContentDisposition(options.fileName),
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Type":
        options.mimeType !== undefined && isSafeDownloadMimeType(options.mimeType)
          ? options.mimeType
          : "application/octet-stream",
    };
  }
  const mimeType = inlineAssetMimeType(filePath, options?.mimeType);
  if (mimeType === "text/html") {
    return {
      ...base,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": HTML_CONTENT_SECURITY_POLICY,
    };
  }
  return {
    ...base,
    "Content-Type": mimeType,
    // XML types render as documents, so they get the same policy as SVG.
    ...(XML_DOCUMENT_MIME_TYPE_PATTERN.test(mimeType)
      ? { "Content-Security-Policy": SVG_CONTENT_SECURITY_POLICY }
      : {}),
  };
}

function assetByteRange(header: string, size: bigint) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const first = match[1] ? BigInt(match[1]) : null;
  const last = match[2] ? BigInt(match[2]) : null;
  if (first !== null && last !== null && last < first) return null;
  if (size === 0n || (first !== null && first >= size) || (first === null && last === 0n)) {
    return { _tag: "Unsatisfiable" as const };
  }
  const start = first ?? (last! >= size ? 0n : size - last!);
  const end = first === null || last === null || last >= size ? size - 1n : last;
  if (!Number.isSafeInteger(Number(start)) || !Number.isSafeInteger(Number(end))) {
    return { _tag: "Unsatisfiable" as const };
  }
  return {
    _tag: "Range" as const,
    offset: start,
    bytesToRead: end - start + 1n,
    contentRange: `bytes ${start}-${end}/${size}`,
  };
}

const FILE_PREVIEW_ETAG_MAX_BYTES = MCP_APP_MAX_HTML_BYTES;

const readBoundedFile = Effect.fn("readBoundedFile")(function* (filePath: string, limit: number) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(filePath);
  if (info.size > BigInt(limit)) return null;
  const chunks = yield* Stream.runCollect(fs.stream(filePath, { bytesToRead: limit + 1 }));
  const size = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  if (size > limit) return null;
  const bytes = new Uint8Array(size);
  let position = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, position);
    position += chunk.byteLength;
  }
  return bytes;
});

const bytesOrHeadResponse = (
  body: Uint8Array,
  headers: Record<string, string>,
  method: "GET" | "HEAD",
  contentType?: string,
) =>
  method === "HEAD"
    ? HttpServerResponse.stream(Stream.empty, {
        status: 200,
        headers,
        contentLength: body.byteLength,
        ...(contentType !== undefined ? { contentType } : {}),
      })
    : HttpServerResponse.uint8Array(body, {
        headers,
        ...(contentType !== undefined ? { contentType } : {}),
      });

const filePreviewHashedResponse = Effect.fn("filePreviewHashedResponse")(function* (
  body: Uint8Array,
  headers: Record<string, string>,
  method: "GET" | "HEAD",
  ifNoneMatch: string | undefined,
  options?: { readonly acceptRanges?: boolean; readonly rangeHeader?: string },
) {
  const digest = yield* Digest.Digest;
  const hash = yield* digest.digestHex(Digest.sha256, body);
  const etag = `W/"fp-${hash.slice(0, 32)}"`;
  if (matchesIfNoneMatch(ifNoneMatch, etag)) {
    return HttpServerResponse.empty({
      status: 304,
      headers: { ...headers, ETag: etag, Vary: "Accept-Encoding" },
    });
  }
  if (options?.acceptRanges) {
    headers["Accept-Ranges"] = "bytes";
  }
  if (options?.rangeHeader) {
    const range = assetByteRange(options.rangeHeader, BigInt(body.byteLength));
    if (range?._tag === "Unsatisfiable") {
      return HttpServerResponse.empty({
        status: 416,
        headers: { ...headers, "Content-Range": `bytes */${body.byteLength}` },
      });
    }
    if (range?._tag === "Range") {
      const start = Number(range.offset);
      return HttpServerResponse.uint8Array(
        body.subarray(start, start + Number(range.bytesToRead)),
        {
          status: 206,
          headers: { ...headers, "Content-Range": range.contentRange },
        },
      );
    }
  }
  headers.ETag = etag;
  return bytesOrHeadResponse(body, headers, method);
});

export const assetFileResponse = Effect.fn("assetFileResponse")(function* (
  asset: {
    readonly path: string;
    readonly download?: boolean;
    readonly fileName?: string;
    readonly mimeType?: string;
    readonly file?: OpenMediaFile;
    readonly renderIntent?: "mcp-app" | "file-preview";
    readonly mcpAppDocumentProof?: string;
    readonly forwardHtmlEscape?: boolean;
  },
  rangeHeader?: string,
  ifRangeHeader?: string,
  method: "GET" | "HEAD" = "GET",
  isFrameNavigation = false,
  conditionalHeaders?: {
    readonly ifNoneMatch?: string | undefined;
    readonly ifModifiedSince?: string | undefined;
  },
) {
  const headers = assetResponseHeaders(asset.path, asset);
  const isFilePreview = asset.renderIntent === "file-preview";
  if (isFilePreview) {
    // The signed URL stays the same while the workspace file changes, so a reload must revalidate.
    headers["Cache-Control"] = "private, no-cache";
  }
  if (
    asset.renderIntent === "mcp-app" &&
    !asset.download &&
    headers["Content-Type"] === "text/html; charset=utf-8"
  ) {
    const bytes = yield* readMcpAppHtml(asset.path);
    if (bytes === null) {
      return HttpServerResponse.text("MCP app is too large to preview.", { status: 413 });
    }
    const html = pipe(
      new TextDecoder().decode(bytes),
      injectMcpAppThemeBootstrap,
      injectMcpAppCookieBootstrap,
    );
    // Never return the proof in a readable cross-origin fetch or cache it for one.
    const proof = asset.mcpAppDocumentProof;
    if (proof !== undefined) headers["Cache-Control"] = "private, no-store";
    headers["Referrer-Policy"] = "no-referrer";
    const body = new TextEncoder().encode(
      proof === undefined || isFrameNavigation ? injectMcpAppDocumentBootstrap(html, proof) : html,
    );
    return bytesOrHeadResponse(body, headers, method);
  }
  const isFilePreviewHtml =
    isFilePreview && !asset.download && headers["Content-Type"] === "text/html; charset=utf-8";
  if (isFilePreviewHtml) {
    const bytes = yield* readMcpAppHtml(asset.path);
    // A page too large to buffer falls through and is served as is, without scroll restoration.
    if (bytes !== null) {
      const script = new TextEncoder().encode(FILE_PREVIEW_SCROLL_SCRIPT);
      const body = new Uint8Array(bytes.byteLength + script.byteLength);
      body.set(bytes);
      body.set(script, bytes.byteLength);
      return yield* filePreviewHashedResponse(
        body,
        headers,
        method,
        conditionalHeaders?.ifNoneMatch,
      );
    }
  }
  if (
    asset.forwardHtmlEscape &&
    !asset.download &&
    headers["Content-Type"] === "text/html; charset=utf-8"
  ) {
    if (method === "HEAD") {
      return HttpServerResponse.stream(Stream.empty, { status: 200, headers });
    }
    const fs = yield* FileSystem.FileSystem;
    return HttpServerResponse.stream(
      fs
        .stream(asset.path)
        .pipe(Stream.concat(Stream.make(new TextEncoder().encode(HTML_RENDER_ESCAPE_SCRIPT)))),
      { headers },
    );
  }
  const mediaFile = asset.file;
  const mediaInfo = mediaFile ? yield* statMediaFile(asset.path, mediaFile) : undefined;
  const isMedia = /^(?:audio|video)\//i.test(asset.mimeType ?? "");
  if (isMedia) {
    // Without file identity, validators cannot guarantee byte equality; attachments must also expire with their URL.
    headers["Cache-Control"] = "private, no-store";
  }
  const hasRangeRequest = method === "GET" && Boolean(rangeHeader) && ifRangeHeader === undefined;
  const isAudioOrVideo = isMedia || /^(?:audio|video)\//i.test(headers["Content-Type"] ?? "");
  if (
    isFilePreview &&
    !isFilePreviewHtml &&
    !mediaFile &&
    !isAudioOrVideo &&
    (!hasRangeRequest || conditionalHeaders?.ifNoneMatch !== undefined)
  ) {
    // Workspace dependencies share a signed URL across edits; hash bounded bytes instead of relying on size/mtime.
    const bytes = yield* readBoundedFile(asset.path, FILE_PREVIEW_ETAG_MAX_BYTES);
    if (bytes !== null) {
      return yield* filePreviewHashedResponse(
        bytes,
        headers,
        method,
        conditionalHeaders?.ifNoneMatch,
        {
          acceptRanges: true,
          ...(hasRangeRequest && rangeHeader !== undefined ? { rangeHeader } : {}),
        },
      );
    }
  }
  let fileInfo: FileSystem.File.Info | undefined;
  if (!isMedia && !isFilePreview) {
    if (mediaInfo) {
      headers["Last-Modified"] = mediaInfo.mtime.toUTCString();
      headers.ETag = weakFileEtag(mediaInfo.size, mediaInfo.mtimeMs);
    } else {
      const fs = yield* FileSystem.FileSystem;
      fileInfo = yield* fs.stat(asset.path);
      const modifiedAt = Option.getOrUndefined(fileInfo.mtime);
      if (modifiedAt !== undefined) {
        headers["Last-Modified"] = modifiedAt.toUTCString();
        headers.ETag = weakFileEtag(fileInfo.size, modifiedAt.getTime());
      }
    }
    // Same-second overwrites share HTTP-date precision; only revalidate signed files with ETag.
    if (matchesIfNoneMatch(conditionalHeaders?.ifNoneMatch, headers.ETag)) {
      return HttpServerResponse.empty({
        status: 304,
        headers: { ...headers, Vary: "Accept-Encoding" },
      });
    }
  }
  let status = 200;
  let offset = 0n;
  let bytesToRead: bigint | undefined;
  {
    headers["Accept-Ranges"] = "bytes";
    // If-Range requires a matching validator. A full response is safe when we cannot validate it.
    if (method === "GET" && rangeHeader && ifRangeHeader === undefined) {
      const fs = yield* FileSystem.FileSystem;
      const info = mediaInfo ?? fileInfo ?? (yield* fs.stat(asset.path));
      const range = assetByteRange(rangeHeader, info.size);
      if (range?._tag === "Unsatisfiable") {
        return HttpServerResponse.empty({
          status: 416,
          headers: { ...headers, "Content-Range": `bytes */${info.size}` },
        });
      }
      if (range?._tag === "Range") {
        status = 206;
        offset = range.offset;
        bytesToRead = range.bytesToRead;
        headers["Content-Range"] = range.contentRange;
      }
    }
  }
  if (mediaFile && mediaInfo) {
    const size = bytesToRead ?? mediaInfo.size;
    headers["Content-Length"] = String(size);
    if (method === "HEAD" || size === 0n) {
      return HttpServerResponse.stream(Stream.empty, { status, headers });
    }
    const body = streamMediaFile(mediaFile, offset, size);
    if (!body) {
      return HttpServerResponse.text("File is too large to preview.", { status: 413 });
    }
    return HttpServerResponse.stream(body, {
      status,
      headers,
    });
  }
  const response = yield* HttpServerResponse.file(asset.path, {
    status,
    offset,
    bytesToRead,
    headers,
  });
  if (isMedia || headers.ETag === undefined) {
    return response.pipe(
      HttpServerResponse.removeHeader("etag"),
      HttpServerResponse.removeHeader("last-modified"),
    );
  }
  return HttpServerResponse.setHeader(response, "etag", headers.ETag);
});

// The default body limit for API routes. Routes that take more set their own limit.
export const API_MAX_BODY_BYTES = 1024 * 1024;
export const layerApiBodyLimit = HttpRouter.middleware(
  Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(API_MAX_BODY_BYTES)),
).layer;

// Node's async zlib runs on the libuv threadpool, which a pending macOS privacy prompt can
// wedge with blocked fs calls. Small in-memory bodies (the environment descriptor's 1 s
// fallback, API JSON) compress synchronously so they still answer; larger ones stay async.
const SYNC_COMPRESSION_MAX_BYTES = 64 * 1024;

const isTextLikeContentType = (contentType: string | undefined): boolean => {
  if (contentType === undefined) return false;
  const lower = contentType.toLowerCase();
  return (
    lower.startsWith("text/") ||
    lower.includes("application/json") ||
    lower.includes("javascript") ||
    lower.includes("xml") ||
    lower.includes("svg")
  );
};

const compressSync = (
  data: Uint8Array,
  algorithm: HttpPlatform.CompressionAlgorithm,
  level: number | undefined,
  contentType: string | undefined,
): Uint8Array => {
  switch (algorithm) {
    case "gzip":
      return NodeZlib.gzipSync(data, { level });
    case "deflate":
      return NodeZlib.deflateSync(data, { level });
    case "br":
      return NodeZlib.brotliCompressSync(data, {
        params: {
          ...(level === undefined ? {} : { [NodeZlib.constants.BROTLI_PARAM_QUALITY]: level }),
          ...(isTextLikeContentType(contentType)
            ? { [NodeZlib.constants.BROTLI_PARAM_MODE]: NodeZlib.constants.BROTLI_MODE_TEXT }
            : {}),
          [NodeZlib.constants.BROTLI_PARAM_SIZE_HINT]: data.byteLength,
        },
      });
    case "zstd":
      return NodeZlib.zstdCompressSync(
        data,
        level === undefined
          ? undefined
          : { params: { [NodeZlib.constants.ZSTD_c_compressionLevel]: level } },
      );
  }
};

const encodedResponse = (
  response: HttpServerResponse.HttpServerResponse,
  algorithm: HttpPlatform.CompressionAlgorithm,
  compressed: Uint8Array,
  contentType: string | undefined,
) => {
  const vary = response.headers.vary;
  const varyHasEncoding = vary?.toLowerCase().includes("accept-encoding") === true;
  const etag = response.headers.etag;
  return HttpServerResponse.setHeaders(
    HttpServerResponse.setBody(
      response,
      HttpBody.uint8Array(compressed, response.headers["content-type"] ?? contentType),
    ),
    {
      "content-length": String(compressed.byteLength),
      "content-encoding": algorithm,
      vary: varyHasEncoding ? vary : vary ? `${vary}, Accept-Encoding` : "Accept-Encoding",
      ...(etag !== undefined && !etag.startsWith("W/") ? { etag: `W/${etag}` } : {}),
    },
  );
};

const withSyncCompression = (compression: HttpPlatform.Compression): HttpPlatform.Compression => ({
  algorithms: compression.algorithms,
  compressResponse(response, algorithm, options) {
    const body = response.body;
    if (body._tag !== "Uint8Array" || body.body.byteLength > SYNC_COMPRESSION_MAX_BYTES) {
      return compression.compressResponse(response, algorithm, options);
    }
    const contentType = response.headers["content-type"] ?? body.contentType;
    return Effect.succeed(
      encodedResponse(
        response,
        algorithm,
        compressSync(body.body, algorithm, algorithm === "br" ? 9 : options?.level, contentType),
        body.contentType,
      ),
    );
  },
});

interface ImmutableAsset {
  readonly encodings: Map<HttpPlatform.CompressionAlgorithm, Uint8Array>;
  readonly size: number;
  readonly contentType: string;
  readonly read: Effect.Effect<Uint8Array, PlatformError.PlatformError>;
  /** The build's own Brotli copy: far smaller than what is quick enough to encode per request. */
  readonly prebuiltBrotli: Effect.Effect<Uint8Array, PlatformError.PlatformError>;
}

// The static route marks GET bodies of hashed build assets here. Compression is negotiated
// after the route returns, so this is how the encoder finds the asset's cached encodings.
const immutableAssetBodies = new WeakMap<HttpBody.HttpBody, ImmutableAsset>();

// Every fresh browser asks for the same hashed build assets, so each is compressed once per
// encoding and file version. A miss reads the whole file before compressing: one code path
// then covers opened files and Electron's no-handle fallback, whatever their size.
const withImmutableAssetCache = (
  compression: HttpPlatform.Compression,
): HttpPlatform.Compression => ({
  algorithms: compression.algorithms,
  compressResponse(response, algorithm, options) {
    const asset = immutableAssetBodies.get(response.body);
    if (asset === undefined) return compression.compressResponse(response, algorithm, options);
    const cached = asset.encodings.get(algorithm);
    if (cached !== undefined) {
      return Effect.succeed(encodedResponse(response, algorithm, cached, asset.contentType));
    }
    const compressNow = asset.read.pipe(
      Effect.flatMap((bytes) =>
        compression
          .compressResponse(
            HttpServerResponse.setBody(
              response,
              HttpBody.uint8Array(bytes, response.headers["content-type"] ?? asset.contentType),
            ),
            algorithm,
            options,
          )
          .pipe(
            Effect.map((encoded) => {
              // A file truncated while it was read must not become the cached copy.
              if (bytes.byteLength === asset.size && encoded.body._tag === "Uint8Array") {
                asset.encodings.set(algorithm, encoded.body.body);
              }
              return encoded;
            }),
          ),
      ),
      Effect.orElseSucceed(() => HttpServerResponse.text("Internal Server Error", { status: 500 })),
    );
    if (algorithm !== "br") return compressNow;
    return asset.prebuiltBrotli.pipe(
      Effect.map((bytes) => {
        asset.encodings.set(algorithm, bytes);
        return encodedResponse(response, algorithm, bytes, asset.contentType);
      }),
      Effect.catch(() => compressNow),
    );
  },
});

const SSE_COMPRESSION_ALGORITHMS = ["br", "zstd", "gzip", "deflate"] as const;
type SseCompressionAlgorithm = (typeof SSE_COMPRESSION_ALGORITHMS)[number];

const negotiateSseEncoding = (header: string | undefined): SseCompressionAlgorithm | undefined => {
  if (header === undefined || header.trim().length === 0) return undefined;
  const scores = new Map<string, number>();
  for (const part of header.split(",")) {
    const [rawName, ...params] = part.trim().split(";");
    const name = rawName?.trim().toLowerCase();
    if (!name) continue;
    let q = 1;
    let valid = true;
    for (const param of params) {
      const [k, v] = param.trim().split("=");
      if (k?.trim().toLowerCase() === "q") {
        const parsed = Number(v?.trim());
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
          valid = false;
        } else {
          q = parsed;
        }
      }
    }
    if (!valid) continue;
    scores.set(name, q);
  }
  const wildcard = scores.get("*");
  const identityQ = scores.get("identity") ?? wildcard ?? 0;
  let best: SseCompressionAlgorithm | undefined;
  let bestQ = 0;
  for (const algorithm of SSE_COMPRESSION_ALGORITHMS) {
    const q = scores.get(algorithm) ?? wildcard ?? 0;
    if (q > bestQ) {
      best = algorithm;
      bestQ = q;
    }
  }
  if (best === undefined || bestQ <= 0 || identityQ > bestQ) return undefined;
  return best;
};

const createSseCompressor = (algorithm: SseCompressionAlgorithm) => {
  switch (algorithm) {
    case "zstd":
      return {
        stream: NodeZlib.createZstdCompress({
          params: { [NodeZlib.constants.ZSTD_c_compressionLevel]: 9 },
        }),
        flushKind: NodeZlib.constants.ZSTD_e_flush,
      };
    case "br":
      return {
        stream: NodeZlib.createBrotliCompress({
          params: {
            [NodeZlib.constants.BROTLI_PARAM_QUALITY]: 6,
            [NodeZlib.constants.BROTLI_PARAM_MODE]: NodeZlib.constants.BROTLI_MODE_TEXT,
          },
        }),
        flushKind: NodeZlib.constants.BROTLI_OPERATION_FLUSH,
      };
    case "gzip":
      return {
        stream: NodeZlib.createGzip({ level: 6 }),
        flushKind: NodeZlib.constants.Z_SYNC_FLUSH,
      };
    case "deflate":
      return {
        stream: NodeZlib.createDeflate({ level: 6 }),
        flushKind: NodeZlib.constants.Z_SYNC_FLUSH,
      };
  }
};

const compressSseStream = <E>(
  source: Stream.Stream<Uint8Array, E>,
  algorithm: SseCompressionAlgorithm,
): Stream.Stream<Uint8Array, E> =>
  Stream.suspend(() => {
    const { stream: compressor, flushKind } = createSseCompressor(algorithm);
    const flush = (chunk: Uint8Array | null) =>
      Effect.callback<Uint8Array>((resume) => {
        const out: Array<Buffer> = [];
        const onData = (data: Buffer) => out.push(data);
        const onError = (error: Error) => {
          cleanup();
          resume(Effect.die(error));
        };
        const onEnd = () => {
          cleanup();
          resume(Effect.succeed(Buffer.concat(out)));
        };
        const cleanup = () => {
          compressor.off("data", onData);
          compressor.off("error", onError);
          compressor.off("end", onEnd);
        };
        compressor.on("data", onData);
        compressor.once("error", onError);
        if (chunk !== null) {
          compressor.write(chunk);
          compressor.flush(flushKind, () => {
            cleanup();
            resume(Effect.succeed(Buffer.concat(out)));
          });
        } else {
          compressor.once("end", onEnd);
          compressor.end();
        }
      });
    return source.pipe(
      Stream.map((chunk): Uint8Array | null => chunk),
      Stream.concat(Stream.succeed(null)),
      Stream.mapEffect(flush),
      Stream.filter((chunk) => chunk.byteLength > 0),
      Stream.ensuring(
        Effect.sync(() => {
          compressor.destroy();
        }),
      ),
    );
  });

const withVaryAcceptEncoding = (
  headers: HttpServerResponse.HttpServerResponse["headers"],
): string => {
  const vary = headers.vary;
  if (vary === undefined || vary.length === 0) return "Accept-Encoding";
  return vary.toLowerCase().includes("accept-encoding") ? vary : `${vary}, Accept-Encoding`;
};

const compressionMiddleware = HttpMiddleware.compression({
  algorithms: ["br", "zstd", "gzip", "deflate"],
  levels: { br: 6, zstd: 9, gzip: 6 },
  minSize: 512,
});

export const layerHttpCompression = HttpRouter.middleware(
  (httpApp) => {
    const compressed = compressionMiddleware(httpApp);
    return Effect.gen(function* () {
      const response = yield* compressed;
      if (response.body._tag !== "Stream" || response.headers["content-encoding"] !== undefined) {
        return response;
      }
      const contentType = response.headers["content-type"] ?? response.body.contentType ?? "";
      if (!contentType.toLowerCase().startsWith("text/event-stream")) {
        return response;
      }
      const request = yield* HttpServerRequest.HttpServerRequest;
      const algorithm = negotiateSseEncoding(request.headers["accept-encoding"]);
      if (algorithm === undefined) return response;
      const nextBody = HttpBody.stream(
        compressSseStream(response.body.stream, algorithm),
        contentType,
      );
      return HttpServerResponse.setHeaders(
        HttpServerResponse.removeHeader(
          HttpServerResponse.setBody(response, nextBody),
          "content-length",
        ),
        {
          "content-encoding": algorithm,
          vary: withVaryAcceptEncoding(response.headers),
        },
      );
    }).pipe(
      Effect.updateService(HttpPlatform.HttpPlatform, (platform) => ({
        ...platform,
        compression: withImmutableAssetCache(withSyncCompression(platform.compression)),
      })),
    );
  },
  { global: true },
);

function withVaryOrigin(
  response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse {
  const existing = response.headers.vary;
  if (
    existing !== undefined &&
    existing.split(",").some((token) => token.trim().toLowerCase() === "origin")
  ) {
    return response;
  }
  return HttpServerResponse.setHeader(
    response,
    "vary",
    existing ? `${existing}, Origin` : "Origin",
  );
}

export const layerBrowserApiCors = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const devOrigin = config.devUrl?.origin;
    // Credentialed dev requests need explicit Vite/Electron origins; originless desktop/native
    // requests and packaged servers use the non-credentialed wildcard.
    const wildcardCors = HttpMiddleware.cors({
      allowedMethods: browserApiCorsAllowedMethods,
      allowedHeaders: browserApiCorsAllowedHeaders,
      exposedHeaders: browserApiCorsExposedHeaders,
      maxAge: 600,
    });
    const devCors = devOrigin
      ? HttpMiddleware.cors({
          allowedOrigins: [devOrigin, ...DESKTOP_RENDERER_ORIGINS, ...config.devAllowedOrigins],
          credentials: true,
          allowedMethods: browserApiCorsAllowedMethods,
          allowedHeaders: browserApiCorsAllowedHeaders,
          exposedHeaders: browserApiCorsExposedHeaders,
          maxAge: 600,
        })
      : undefined;
    return HttpRouter.middleware(
      (httpEffect) => {
        const withWildcardCors = wildcardCors(httpEffect);
        const withDevCors = devCors ? devCors(httpEffect) : undefined;
        return Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
          const path = request.url.split("?", 1)[0];
          if (path === MCP_HTTP_PATH || path?.startsWith(`${MCP_HTTP_PATH}/up/`)) return httpEffect;
          if (!withDevCors) return withWildcardCors;
          if (request.headers.origin !== undefined) return withDevCors;
          if (request.method === "OPTIONS") {
            return Effect.map(withWildcardCors, withVaryOrigin);
          }
          return HttpEffect.appendPreResponseHandler((_request, response) =>
            Effect.succeed(withVaryOrigin(response)),
          ).pipe(Effect.andThen(withWildcardCors));
        });
      },
      { global: true },
    );
  }),
);

function isLoopbackHostname(hostname: string): boolean {
  const normalizedHostname = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1");
  return LOOPBACK_HOSTNAMES.has(normalizedHostname);
}

function resolveDevRedirectUrl(devUrl: URL, requestUrl: URL): string {
  const redirectUrl = new URL(devUrl.toString());
  redirectUrl.pathname = requestUrl.pathname;
  redirectUrl.search = requestUrl.search;
  redirectUrl.hash = requestUrl.hash;
  return redirectUrl.toString();
}

const authenticateRawRouteWithScope =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* (
    scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
      Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
        failEnvironmentAuthInvalid(
          EnvironmentAuth.serverAuthCredentialReason(error),
          EnvironmentAuth.serverAuthDpopFailureReason(error),
          EnvironmentAuth.serverAuthCredentialFailureReason(error),
        ),
      ),
      Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
        failEnvironmentInternal("internal_error", error),
      ),
    );
    if (!session.scopes.includes(scope)) {
      return yield* failEnvironmentScopeRequired(scope);
    }
  });

const ENVIRONMENT_CHALLENGE_REGEX = /^[A-Za-z0-9._~-]{1,128}$/u;

function normalizePemToDer(pem: string): Uint8Array {
  const b64 = pem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const bin = globalThis.atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function buildEnvironmentIdentityChallengeMessage(input: {
  readonly challenge: string;
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly issuedAt: string;
}): Uint8Array {
  return new TextEncoder().encode(
    `openconnect-env-identity-v1\n${stableStringify({
      challenge: input.challenge,
      environmentId: input.environmentId,
      environmentPublicKey: input.environmentPublicKey.trim(),
      issuedAt: input.issuedAt,
    })}`,
  );
}

async function signEnvironmentIdentityChallenge(input: {
  readonly challenge: string;
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly issuedAt: string;
  readonly privateKeyPem: string;
}): Promise<string> {
  const der = normalizePemToDer(input.privateKeyPem);
  const key = await globalThis.crypto.subtle.importKey(
    "pkcs8",
    der.buffer.slice(der.byteOffset, der.byteOffset + der.byteLength) as ArrayBuffer,
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  const msg = buildEnvironmentIdentityChallengeMessage(input);
  const sig = await globalThis.crypto.subtle.sign(
    { name: "Ed25519" },
    key,
    msg.buffer.slice(msg.byteOffset, msg.byteOffset + msg.byteLength) as ArrayBuffer,
  );
  return Base64Url.encode(new Uint8Array(sig));
}

export const layerServerEnvironmentHttpApi = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "metadata",
  Effect.fnUntraced(function* (handlers) {
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    const secretStoreOpt = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
    const signatureOpt = yield* Effect.serviceOption(Signature.Signature);
    return handlers.handle(
      "descriptor",
      Effect.fn("environment.metadata.descriptor")(function* (args) {
        yield* annotateEnvironmentRequest(args.endpoint.identifier);
        const descriptor = yield* serverEnvironment.getDescriptor;
        const request = yield* HttpServerRequest.HttpServerRequest;
        const challenge =
          Option.getOrUndefined(requestUrl(request))?.searchParams.get("challenge") ?? null;
        if (challenge === null) {
          return descriptor;
        }
        if (!ENVIRONMENT_CHALLENGE_REGEX.test(challenge)) {
          return HttpServerResponse.jsonUnsafe(
            { error: "invalid_challenge" },
            { status: 400 },
          ) as unknown as typeof descriptor;
        }
        if (Option.isNone(secretStoreOpt) || Option.isNone(signatureOpt)) {
          return descriptor;
        }
        const keyPair = yield* getOrCreateEnvironmentKeyPairFromSecretStore(
          secretStoreOpt.value,
        ).pipe(
          Effect.provideService(Signature.Signature, signatureOpt.value),
          Effect.orElseSucceed(() => null),
        );
        if (!keyPair) {
          return descriptor;
        }
        const issuedAt = DateTime.formatIso(yield* DateTime.now);
        const environmentPublicKey = keyPair.publicKey.trim();
        const signature = yield* Effect.promise(() =>
          signEnvironmentIdentityChallenge({
            challenge,
            environmentId: descriptor.environmentId,
            environmentPublicKey,
            issuedAt,
            privateKeyPem: keyPair.privateKey,
          }),
        );
        const signedDescriptor: SignedExecutionEnvironmentDescriptor = {
          ...descriptor,
          identityProof: {
            challenge,
            environmentId: descriptor.environmentId,
            environmentPublicKey,
            issuedAt,
            signature,
          },
        };
        return HttpServerResponse.jsonUnsafe(signedDescriptor, {
          headers: { "cache-control": "no-store" },
        }) as unknown as typeof descriptor;
      }, traceRelayRequest),
    );
  }),
);

// Answers only for a launch that was handed a readiness secret, so the desktop app can tell the
// backend it started from any other listener at the same address.
export const layerDesktopReadinessProofRoute = HttpRouter.add(
  "GET",
  DESKTOP_READINESS_PROOF_PATH,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const secret = config.desktopReadinessSecret;
    const challenge = Option.getOrUndefined(requestUrl(request))?.searchParams.get(
      DESKTOP_READINESS_CHALLENGE_PARAM,
    );
    if (
      secret === undefined ||
      !challenge ||
      challenge.length > DESKTOP_READINESS_CHALLENGE_MAX_LENGTH
    ) {
      return HttpServerResponse.empty({ status: 404 });
    }
    return HttpServerResponse.text(yield* desktopReadinessProof(secret, challenge));
  }),
);

class DecodeOtlpTraceRecordsError extends Schema.TaggedError<DecodeOtlpTraceRecordsError>()(
  "DecodeOtlpTraceRecordsError",
  { cause: Schema.Defect() },
) {}

// Tracing once-per-second renderer exports would create more spans than it forwards.
export const layerOtlpTracesProxyRoute = HttpRouter.add(
  "POST",
  OTLP_TRACES_PROXY_PATH,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const config = yield* ServerConfig.ServerConfig;
    const otlpTracesUrl = config.otlpTracesUrl;
    const otlpHeaders = config.otlpTracesExport.headers;
    const browserTraceCollector = yield* BrowserTraceCollector.BrowserTraceCollector;
    const httpClient = yield* HttpClient.HttpClient;
    const serialization = yield* OtlpSerialization.OtlpSerialization;
    const bodyJson = cast<unknown, OtlpTracer.TraceData>(yield* request.json);

    yield* Effect.try({
      try: () => decodeOtlpTraceRecords(bodyJson),
      catch: (cause) => new DecodeOtlpTraceRecordsError({ cause }),
    }).pipe(
      Effect.flatMap((records) => browserTraceCollector.record(records)),
      Effect.catch((cause) => Effect.logWarning("Failed to decode browser OTLP traces", { cause })),
    );

    if (otlpTracesUrl === undefined) {
      return HttpServerResponse.empty({ status: 204 });
    }

    const proxyHttpClient = HttpClient.withScope(
      HttpClient.transform(httpClient, (response) =>
        Effect.provideService(response, FetchHttpClient.RequestInit, { redirect: "manual" }),
      ),
    );

    return yield* proxyHttpClient
      .post(otlpTracesUrl, {
        body: serialization.traces(bodyJson),
        headers: otlpHeaders,
      })
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.timeout(OTLP_TRACES_PROXY_TIMEOUT),
        Effect.scoped,
        Effect.as(HttpServerResponse.empty({ status: 204 })),
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to export browser OTLP traces", {
            cause,
            otlpTracesUrl: HttpObservability.redactConfiguredUrl(otlpTracesUrl),
          }),
        ),
        // The configured URL can carry a collector key under any query name.
        HttpObservability.redactingEveryUrlParam,
        // The spans are already recorded locally; a failure here would pause the browser
        // exporter and drop later spans from local diagnostics too.
        Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 204 })),
      );
  }).pipe(
    Effect.provideService(
      HttpIncomingMessage.MaxBodySize,
      ByteSize.bytes(OTLP_TRACES_PROXY_MAX_BODY_BYTES),
    ),
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    }),
    HttpMiddleware.decompression({ maxDecompressedSize: API_MAX_BODY_BYTES }),
    Effect.withTracerEnabled(false),
  ),
);

const UNTRACED_REQUEST_PATHS: ReadonlySet<string> = new Set([OTLP_TRACES_PROXY_PATH]);

// HttpRouter.serve builds routes privately; provide the server-wide TracerDisabledWhen to the served layer.
const layerUntracedRequests = Layer.succeed(HttpMiddleware.TracerDisabledWhen)((request) => {
  const queryIndex = request.url.indexOf("?");
  return UNTRACED_REQUEST_PATHS.has(
    queryIndex === -1 ? request.url : request.url.slice(0, queryIndex),
  );
});

// Signed URLs carry their bearer token in the path; spans and request logs record it as REDACTED.
const SIGNED_URL_ROUTE_OPTIONS = { redactedParams: ["*"] };

export const withUntracedRequests = Layer.provide(layerUntracedRequests);

// Request spans otherwise parent to the server's lifetime span, so every request shares one trace id.
export const withRootRequestSpans = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
  Layer.fromBuild((memoMap, scope) =>
    Layer.buildWithMemoMap(layer, memoMap, scope).pipe(
      // ParentSpan is optional to every reader, so removing it leaves R satisfied.
      Effect.updateContext(
        (context: Context.Context<R>) =>
          Context.omit(Tracer.ParentSpan)(context) as Context.Context<R>,
      ),
    ),
  );

export const layerAssetRoute = HttpRouter.add(
  "GET",
  `${ASSET_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const suffix = url.value.pathname.slice(`${ASSET_ROUTE_PREFIX}/`.length);
    const separatorIndex = suffix.indexOf("/");
    if (separatorIndex <= 0) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    const asset = yield* resolveAsset(
      suffix.slice(0, separatorIndex),
      suffix.slice(separatorIndex + 1),
    );
    if (!asset) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }
    if (asset.kind === "bytes") {
      const digest = yield* Digest.Digest;
      const hash = yield* digest.digestHex(Digest.sha256, asset.bytes);
      const etag = `W/"b-${hash.slice(0, 32)}"`;
      const headers = {
        "cache-control": "private, max-age=3600",
        "x-content-type-options": "nosniff",
        etag,
      };
      if (matchesIfNoneMatch(request.headers["if-none-match"], etag)) {
        return HttpServerResponse.empty({
          status: 304,
          headers: { ...headers, vary: "Accept-Encoding" },
        });
      }
      return bytesOrHeadResponse(
        asset.bytes,
        headers,
        request.method === "HEAD" ? "HEAD" : "GET",
        asset.mimeType,
      );
    }
    if (asset.kind === "source-control-media") {
      return yield* sourceControlMediaResponse(asset, request.headers).pipe(
        Effect.tapError((cause) =>
          // The URL can carry a token in its query string, and the error keeps the request it
          // failed on; the host and the failure kind are enough to diagnose.
          Effect.logWarning("Failed to fetch source control media.", {
            host: URL.canParse(asset.url) ? new URL(asset.url).host : undefined,
            reason: cause.reason._tag,
          }),
        ),
        Effect.orElseSucceed(() =>
          HttpServerResponse.empty({
            status: 502,
            headers: { "cache-control": "private, no-store", "x-content-type-options": "nosniff" },
          }),
        ),
      );
    }
    return yield* assetFileResponse(
      { ...asset, forwardHtmlEscape: url.value.searchParams.has(HTML_RENDER_FULLSCREEN_PARAM) },
      request.method === "GET" ? request.headers.range : undefined,
      request.headers["if-range"],
      request.method === "HEAD" ? "HEAD" : "GET",
      request.headers.origin === undefined &&
        (request.headers["sec-fetch-mode"] ?? "navigate") === "navigate" &&
        (request.headers["sec-fetch-dest"] ?? "iframe") === "iframe",
      {
        ifNoneMatch: request.headers["if-none-match"],
        ifModifiedSince: request.headers["if-modified-since"],
      },
    ).pipe(
      Effect.orElseSucceed(() => HttpServerResponse.text("Internal Server Error", { status: 500 })),
    );
  }),
  SIGNED_URL_ROUTE_OPTIONS,
);

export const layerAttachmentUploadRoute = HttpRouter.add(
  "POST",
  `${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const token = url.value.pathname.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
    if (!token) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }
    const claims = yield* validateAttachmentUploadToken(token);
    if (!claims) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    const contentLengthHeader = request.headers["content-length"];
    if (
      contentLengthHeader !== undefined &&
      (!Number.isInteger(Number(contentLengthHeader)) ||
        Number(contentLengthHeader) !== claims.sizeBytes)
    ) {
      return HttpServerResponse.text("Content-Length must match the upload size.", {
        status: 400,
      });
    }

    const large = claims.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES;
    // A relay or tunnel has its own body limit, and the bytes travel on this request.
    if (large && !isDirectRouteRequest(request)) {
      return HttpServerResponse.text("This connection accepts files up to 50 MB.", {
        status: 413,
      });
    }

    // The store reads the body only after it accepts the upload, so a refused upload is not read
    // and keeps its time limit. The request stream stays in the route scope until the response
    // is sent.
    const scope = yield* Effect.scope;
    const stored = yield* storeAttachmentUpload(
      claims,
      Stream.fromPull(
        Effect.suspend(() => {
          if (large) allowLongUpload(NodeHttpServerRequest.toIncomingMessage(request));
          return Stream.toPull(request.stream);
        }).pipe(Effect.provideService(Scope.Scope, scope)),
      ),
    );
    return stored.ok
      ? HttpServerResponse.empty({ status: 204 })
      : HttpServerResponse.text(stored.detail, { status: stored.status });
  }),
  SIGNED_URL_ROUTE_OPTIONS,
);

const decodeBuildManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        file: Schema.String,
        css: Schema.optional(Schema.Array(Schema.String)),
        assets: Schema.optional(Schema.Array(Schema.String)),
      }),
    ),
  ),
);

const loadImmutableBuildAssets = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const staticDir =
    config.staticDir ?? (config.devUrl ? yield* ServerConfig.resolveStaticDir() : undefined);
  if (!staticDir) return new Set<string>();
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.readFileString(path.join(staticDir, ".vite", "manifest.json")).pipe(
    Effect.flatMap(decodeBuildManifest),
    Effect.map(
      (manifest) =>
        new Set(
          Object.values(manifest).flatMap((entry) => [
            entry.file,
            ...(entry.css ?? []),
            ...(entry.assets ?? []),
          ]),
        ),
    ),
    Effect.orElseSucceed(() => new Set<string>()),
  );
});

const openStaticFile = Effect.fn("openStaticFile")(function* (filePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathInfo = yield* fileSystem.stat(filePath).pipe(Effect.orElseSucceed(() => null));
  if (pathInfo?.type !== "File") return null;
  const file = yield* fileSystem.open(filePath, { flag: "r" }).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed(null) : Effect.fail(error),
    }),
  );
  // Electron asar can stat and read files even when opening a handle returns NotFound.
  // Refresh path metadata because the file may have been replaced since the first stat.
  const info = yield* file === null ? fileSystem.stat(filePath) : file.stat;
  return info.type === "File" ? { file, info } : null;
});

const streamStaticFile = (file: FileSystem.File, size: bigint) =>
  Stream.unfold(
    0n,
    Effect.fnUntraced(function* (offset: bigint) {
      if (offset >= size) return;
      const remaining = size - offset;
      const bytes = yield* file.readAlloc(Number(remaining < 65_536n ? remaining : 65_536n));
      if (Option.isNone(bytes)) return;
      return [bytes.value, offset + BigInt(bytes.value.byteLength)] as const;
    }),
  );

// The app can approve agents and start threads in one click, so no other site may frame it.
const SPA_FRAME_HEADERS = {
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
};

const handleStaticAndDevRequest = Effect.fn("handleStaticAndDevRequest")(
  function* (
    immutableBuildAssets: ReadonlySet<string>,
    encodedAssets: Map<
      string,
      { readonly etag: string; readonly encodings: ImmutableAsset["encodings"] }
    >,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);

    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const config = yield* ServerConfig.ServerConfig;
    if (config.devUrl && isDevProxiedPath(url.value.pathname)) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    if (config.devUrl && isLoopbackHostname(url.value.hostname)) {
      return HttpServerResponse.redirect(resolveDevRedirectUrl(config.devUrl, url.value), {
        status: 302,
      });
    }

    const staticDir =
      config.staticDir ?? (config.devUrl ? yield* ServerConfig.resolveStaticDir() : undefined);
    if (!staticDir && config.devUrl) {
      // `vp run dev --share --built` prints the pairing URL before its first
      // web build lands in apps/web/dist. Reload until it does.
      return HttpServerResponse.text(
        '<!doctype html><meta http-equiv="refresh" content="2"><p>Waiting for the first web build. This page reloads by itself.</p>',
        { status: 503, contentType: "text/html", headers: { "Retry-After": "2" } },
      );
    }
    if (!staticDir) {
      return HttpServerResponse.text("No static directory configured and no dev URL set.", {
        status: 503,
      });
    }

    const path = yield* Path.Path;
    const staticRoot = path.resolve(staticDir);
    const staticRequestPath = url.value.pathname === "/" ? "/index.html" : url.value.pathname;
    const rawStaticRelativePath = staticRequestPath.replace(/^[/\\]+/, "");
    const hasRawLeadingParentSegment = rawStaticRelativePath.startsWith("..");
    const staticRelativePath = path.normalize(rawStaticRelativePath).replace(/^[/\\]+/, "");
    const hasPathTraversalSegment = staticRelativePath.startsWith("..");
    if (
      staticRelativePath.length === 0 ||
      hasRawLeadingParentSegment ||
      hasPathTraversalSegment ||
      staticRelativePath.includes("\0")
    ) {
      return HttpServerResponse.text("Invalid static file path", { status: 400 });
    }

    const isWithinStaticRoot = (candidate: string) =>
      candidate === staticRoot ||
      candidate.startsWith(staticRoot.endsWith(path.sep) ? staticRoot : `${staticRoot}${path.sep}`);

    let filePath = path.resolve(staticRoot, staticRelativePath);
    if (!isWithinStaticRoot(filePath)) {
      return HttpServerResponse.text("Invalid static file path", { status: 400 });
    }

    const ext = path.extname(filePath);
    if (!ext) {
      filePath = path.resolve(filePath, "index.html");
      if (!isWithinStaticRoot(filePath)) {
        return HttpServerResponse.text("Invalid static file path", { status: 400 });
      }
    }

    let opened = yield* openStaticFile(filePath);
    if (!opened) {
      filePath = path.resolve(staticRoot, "index.html");
      opened = yield* openStaticFile(filePath);
      if (!opened) {
        return HttpServerResponse.text("Not Found", { status: 404 });
      }
    }
    const fileInfo = opened.info;
    const mimeType = Option.getOrElse(
      Mime.getType(filePath),
      () => mediaMimeTypeFromExtension(path.extname(filePath)) ?? "application/octet-stream",
    );
    const isHtml = mimeType === "text/html";

    // A hash-like name is not enough: custom static files can use the same naming pattern.
    const relativePath = path.relative(staticRoot, filePath).replaceAll("\\", "/");
    const immutable =
      !isHtml &&
      /^assets\/.+-[\w-]{8}\.[^/]+$/.test(relativePath) &&
      immutableBuildAssets.has(relativePath);
    const cacheControl = immutable ? "public, max-age=31536000, immutable" : "no-cache";
    const validators = (info: FileSystem.File.Info) => {
      // Deployments can preserve HTML size and mtime while changing its bundle URLs.
      const modifiedAt = isHtml ? undefined : Option.getOrUndefined(info.mtime);
      return modifiedAt
        ? {
            ETag: weakFileEtag(info.size, modifiedAt.getTime()),
            "Last-Modified": modifiedAt.toUTCString(),
          }
        : {};
    };
    const headers: Record<string, string> = {
      "Cache-Control": cacheControl,
      ...(isHtml ? SPA_FRAME_HEADERS : {}),
      ...validators(fileInfo),
    };
    const etag = headers.ETag;
    const lastModified = headers["Last-Modified"];

    // If-None-Match precedes dates and uses weak GET/HEAD comparison even across compression.
    const unchanged = matchesConditionalHeaders({
      ifNoneMatch: request.headers["if-none-match"],
      ifModifiedSince: request.headers["if-modified-since"],
      etag,
      lastModified,
    });
    if (!isHtml && unchanged) {
      return HttpServerResponse.empty({
        status: 304,
        headers: { ...headers, Vary: "Accept-Encoding" },
      });
    }

    const contentType = isHtml ? "text/html; charset=utf-8" : mimeType;
    const fileSystem = yield* FileSystem.FileSystem;
    // The ETag names the file version, so a replaced file is compressed again. HEAD is left
    // out because its body is never read.
    const cacheEncodings = (
      response: HttpServerResponse.HttpServerResponse,
      version: string | undefined,
      size: number,
      read: ImmutableAsset["read"],
    ) => {
      if (!immutable || version === undefined || request.method === "HEAD") return response;
      let encoded = encodedAssets.get(relativePath);
      if (encoded?.etag !== version) {
        encoded = { etag: version, encodings: new Map() };
        encodedAssets.set(relativePath, encoded);
      }
      immutableAssetBodies.set(response.body, {
        encodings: encoded.encodings,
        size,
        contentType,
        read,
        prebuiltBrotli: fileSystem.readFile(`${filePath}.br`),
      });
      return response;
    };
    if (opened.file === null && request.method !== "HEAD") {
      // Complete fallback reads before success headers; stream errors arrive too late for a 500.
      const bytes = yield* fileSystem.readFile(filePath);
      const info = yield* fileSystem.stat(filePath);
      const fallbackValidators = validators({ ...info, size: ByteSize.bytes(bytes.byteLength) });
      return cacheEncodings(
        HttpServerResponse.uint8Array(bytes, {
          headers: {
            "Cache-Control": cacheControl,
            ...(isHtml ? SPA_FRAME_HEADERS : {}),
            ...fallbackValidators,
          },
          contentType,
        }),
        fallbackValidators.ETag,
        bytes.byteLength,
        Effect.succeed(bytes),
      );
    }
    // The request scope closes the handle for GET, HEAD, 304, errors, and cancellation.
    // HEAD still passes through compression, which selects headers without reading the stream.
    const stream =
      opened.file === null ? Stream.empty : streamStaticFile(opened.file, fileInfo.size);
    return cacheEncodings(
      HttpServerResponse.stream(stream, {
        headers,
        contentType,
        contentLength: Number(fileInfo.size),
      }),
      etag,
      Number(fileInfo.size),
      Stream.runCollect(stream).pipe(Effect.map((chunks) => Buffer.concat(chunks))),
    );
  },
  Effect.catchTags({
    PlatformError: () =>
      Effect.succeed(HttpServerResponse.text("Internal Server Error", { status: 500 })),
  }),
);

export const layerStaticAndDevRoute = Layer.unwrap(
  loadImmutableBuildAssets.pipe(
    Effect.map((assets) =>
      HttpRouter.add("GET", "*", handleStaticAndDevRequest(assets, new Map())),
    ),
  ),
);
