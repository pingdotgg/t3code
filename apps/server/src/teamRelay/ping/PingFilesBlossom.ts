/**
 * Streaming Blossom (BUD-01/02) upload, download and copy for Ping files.
 *
 * Blossom requires `x=<sha256>` in the Authorization header and `Content-Length` before any bytes
 * are read, so uploads stream chunk-by-chunk into a temporary file while hashing incrementally and
 * then stream that file to `PUT /upload`. Neither upload nor download holds whole files in RAM.
 */
// oxlint-disable effecttsgo/node-builtin-import -- streaming SHA-256, openAsBlob and os.tmpdir have no Effect equivalent.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import { schnorr } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, randomBytes } from "@noble/hashes/utils";
import { PING_FILES_MAX_UPLOAD_BYTES } from "@t3tools/contracts/pingFiles";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import { nostrAuthorization } from "../nip98.ts";

const encoder = new TextEncoder();
const BLOSSOM_AUTH_SECONDS = 300;
const UPLOAD_TIMEOUT = "5 minutes";
const DOWNLOAD_TIMEOUT = "5 minutes";
const TEMP_FILE_PREFIXES = ["ping-upload-", "ping-copy-"] as const;
/** Subdirectory under this server's own `stateDir` for staged uploads and copies. */
export const PING_FILES_TEMP_SUBDIR = "ping-files-tmp";

const isDiskFullError = (error: unknown): boolean => {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    if ("code" in current && current.code === "ENOSPC") return true;
    if (
      "reason" in current &&
      current.reason !== null &&
      typeof current.reason === "object" &&
      "cause" in current.reason
    ) {
      if (isDiskFullError(current.reason.cause)) return true;
    }
    if (
      "message" in current &&
      typeof current.message === "string" &&
      /\bENOSPC\b/.test(current.message)
    ) {
      return true;
    }
    current = "cause" in current ? current.cause : null;
  }
  return false;
};

const tempWriteError = (cause: unknown, fallbackDetail: string) =>
  isDiskFullError(cause)
    ? new TeamRelayError({
        reason: "failed",
        detail: "Not enough disk space for this file.",
        status: 507,
      })
    : new TeamRelayError({ reason: "failed", detail: fallbackDetail });

/**
 * Removes leftover `ping-upload-*` and `ping-copy-*` temp files inside this server's own
 * staging directory (`directory` is required so shared `os.tmpdir()` is never swept).
 */
export const cleanupLeftoverPingTempFiles = Effect.fn("PingFiles.cleanupLeftoverTempFiles")(
  function* (directory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const entries = yield* fs
      .readDirectory(directory)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const name of entries) {
      if (!TEMP_FILE_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
      yield* fs
        .remove(path.join(directory, name), { force: true })
        .pipe(Effect.orElseSucceed(() => undefined));
    }
  },
);

const decodeUpload = Schema.decodeUnknownEffect(
  Schema.Struct({ sha256: Schema.String, size: Schema.Number }),
);

/** The relay's HTTP origin for Blossom, derived from its `ws://` or `wss://` URL. */
const blossomEndpoint = (relayUrl: string): string => {
  const url = new URL(relayUrl);
  url.protocol = url.protocol === "ws:" ? "http:" : "https:";
  return url.toString();
};

/** A kind 24242 Blossom auth header (BUD-01) naming one blob and optional group id. */
const blossomAuthorization = (
  key: Uint8Array,
  verb: "upload" | "get",
  sha256Hex: string,
  now: number,
  groupId?: string,
): string => {
  const pubkey = bytesToHex(schnorr.getPublicKey(key));
  const tags = [
    ["t", verb],
    ["x", sha256Hex],
    ["expiration", String(now + BLOSSOM_AUTH_SECONDS)],
    ...(groupId ? [["h", groupId]] : []),
  ];
  const id = bytesToHex(sha256(encoder.encode(JSON.stringify([0, pubkey, now, 24242, tags, ""]))));
  const sig = bytesToHex(schnorr.sign(id, key));
  return nostrAuthorization({ id, pubkey, created_at: now, kind: 24242, tags, content: "", sig });
};

const blossomFailure = (response: HttpClientResponse.HttpClientResponse) =>
  new TeamRelayError({
    reason: "refused",
    detail:
      response.headers["x-reason"] ?? `The relay's file store answered HTTP ${response.status}.`,
    status: response.status,
  });

const blossomUnreachable = () =>
  new TeamRelayError({
    reason: "unreachable",
    detail: "The relay's file store couldn't be reached.",
  });

/**
 * Streams an incoming byte stream to a temporary file while hashing SHA-256 incrementally,
 * verifies its exact size, then streams that file to Blossom `PUT /upload` with `Content-Length`.
 */
export const streamUploadToBlossom = Effect.fn("PingFiles.streamUploadToBlossom")(function* <
  E,
  R,
>(input: {
  readonly relayUrl: string;
  readonly secretKey: Uint8Array;
  readonly groupId: string;
  readonly mime: string;
  readonly expectedSize: number;
  readonly bodyStream: Stream.Stream<Uint8Array, E, R>;
  readonly tempDir?: string | undefined;
}) {
  if (input.expectedSize <= 0) {
    return yield* new TeamRelayError({ reason: "refused", detail: "The file is empty." });
  }
  if (input.expectedSize > PING_FILES_MAX_UPLOAD_BYTES) {
    return yield* new TeamRelayError({
      reason: "too-large",
      detail: `Files are at most ${Math.floor(PING_FILES_MAX_UPLOAD_BYTES / (1024 * 1024))} MB.`,
    });
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const stagingDir = input.tempDir ?? NodeOS.tmpdir();
  if (input.tempDir !== undefined) {
    yield* fs
      .makeDirectory(stagingDir, { recursive: true, mode: 0o700 })
      .pipe(
        Effect.mapError((cause) =>
          tempWriteError(cause, "Could not prepare upload staging folder."),
        ),
      );
  }
  const tempId = bytesToHex(randomBytes(12));
  const tempPath = path.join(stagingDir, `ping-upload-${tempId}.part`);

  return yield* Effect.gen(function* () {
    const hash = NodeCrypto.createHash("sha256");
    let receivedBytes = 0;
    let overflowed = false;

    yield* Stream.run(
      input.bodyStream.pipe(
        Stream.takeWhile((chunk) => {
          receivedBytes += chunk.byteLength;
          if (receivedBytes > input.expectedSize) {
            overflowed = true;
            return false;
          }
          hash.update(chunk);
          return true;
        }),
      ),
      fs.sink(tempPath, { flag: "wx", mode: 0o600 }),
    ).pipe(
      Effect.tapError((cause) => Effect.logDebug("Failed to stream Ping upload.", { cause })),
      Effect.mapError((cause) => tempWriteError(cause, "Could not read the uploaded file.")),
    );

    if (overflowed || receivedBytes !== input.expectedSize) {
      return yield* new TeamRelayError({
        reason: "refused",
        detail: `Uploaded size (${receivedBytes} bytes) did not match expected size (${input.expectedSize} bytes).`,
      });
    }

    const digest = hash.digest("hex");
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const contentType = input.mime.trim() || "application/octet-stream";
    // openAsBlob streams from disk without holding the file in RAM, and FetchHttpClient sends
    // Content-Length for a Blob (unlike a raw stream, which FetchHttpClient sends chunked -> 411).
    const fileBlob = yield* Effect.tryPromise({
      try: () => NodeFS.openAsBlob(tempPath, { type: contentType }),
      catch: () =>
        new TeamRelayError({
          reason: "failed",
          detail: "Could not open the staged upload file.",
        }),
    });

    const response = yield* http
      .execute(
        HttpClientRequest.put(new URL("/upload", blossomEndpoint(input.relayUrl)).toString()).pipe(
          HttpClientRequest.setHeader(
            "authorization",
            blossomAuthorization(input.secretKey, "upload", digest, now, input.groupId),
          ),
          HttpClientRequest.setBody(HttpBody.raw(fileBlob, { contentType })),
        ),
      )
      .pipe(Effect.timeout(UPLOAD_TIMEOUT), Effect.mapError(blossomUnreachable));

    if (response.status !== 200) return yield* blossomFailure(response);
    const uploaded = yield* response.json.pipe(
      Effect.flatMap(decodeUpload),
      Effect.tapError((cause) => Effect.logDebug("Unexpected Blossom upload response.", { cause })),
      Effect.mapError(
        () =>
          new TeamRelayError({
            reason: "failed",
            detail: "The relay returned an unexpected upload response.",
          }),
      ),
    );
    return { sha256: uploaded.sha256, size: uploaded.size };
  }).pipe(
    Effect.ensuring(
      fs.remove(tempPath, { force: true }).pipe(Effect.orElseSucceed(() => undefined)),
    ),
  );
});

/** Opens a streaming `GET` or `HEAD` response from Blossom without buffering the body. */
export const streamDownloadFromBlossom = Effect.fn("PingFiles.streamDownloadFromBlossom")(
  function* (input: {
    readonly relayUrl: string;
    readonly secretKey: Uint8Array;
    readonly sha256: string;
    readonly method?: "GET" | "HEAD";
    readonly range?: string | undefined;
  }) {
    const http = yield* HttpClient.HttpClient;
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const method = input.method ?? "GET";
    let request = (
      method === "HEAD"
        ? HttpClientRequest.head(
            new URL(`/${input.sha256}`, blossomEndpoint(input.relayUrl)).toString(),
          )
        : HttpClientRequest.get(
            new URL(`/${input.sha256}`, blossomEndpoint(input.relayUrl)).toString(),
          )
    ).pipe(
      HttpClientRequest.setHeader(
        "authorization",
        blossomAuthorization(input.secretKey, "get", input.sha256, now),
      ),
    );
    if (input.range && method === "GET") {
      request = HttpClientRequest.setHeader(request, "range", input.range);
    }

    const response = yield* http
      .execute(request)
      .pipe(Effect.timeout(DOWNLOAD_TIMEOUT), Effect.mapError(blossomUnreachable));
    if (response.status !== 200 && response.status !== 206) return yield* blossomFailure(response);

    const rawLength = response.headers["content-length"];
    const parsedLength = rawLength !== undefined ? Number(rawLength) : undefined;
    const rawWebBody =
      "source" in response &&
      response.source !== null &&
      typeof response.source === "object" &&
      "body" in response.source &&
      response.source.body instanceof ReadableStream
        ? response.source.body
        : null;
    const cancel = rawWebBody
      ? Effect.tryPromise({
          try: () => rawWebBody.cancel(),
          catch: () => undefined,
        }).pipe(Effect.asVoid, Effect.ignore)
      : Effect.scoped(Stream.toPull(response.stream)).pipe(Effect.asVoid, Effect.ignore);
    return {
      status: response.status,
      mime: response.headers["content-type"] ?? "application/octet-stream",
      contentLength:
        parsedLength !== undefined && Number.isSafeInteger(parsedLength) && parsedLength >= 0
          ? parsedLength
          : undefined,
      contentRange: response.headers["content-range"],
      stream: response.stream,
      cancel,
    };
  },
);

/**
 * Copies a blob from Blossom into `destinationGroupId` by streaming through a temporary file,
 * so forwarding or sharing large files (up to 100 MiB) never buffers whole files in RAM.
 */
export const streamCopyBlossomBlob = Effect.fn("PingFiles.streamCopyBlossomBlob")(
  function* (input: {
    readonly relayUrl: string;
    readonly secretKey: Uint8Array;
    readonly sha256: string;
    readonly destinationGroupId: string;
    readonly mime: string;
    readonly tempDir?: string | undefined;
  }) {
    const downloaded = yield* streamDownloadFromBlossom({
      relayUrl: input.relayUrl,
      secretKey: input.secretKey,
      sha256: input.sha256,
    });
    if (
      downloaded.contentLength !== undefined &&
      downloaded.contentLength > PING_FILES_MAX_UPLOAD_BYTES
    ) {
      yield* downloaded.cancel;
      return yield* new TeamRelayError({
        reason: "too-large",
        detail: `Files are at most ${Math.floor(PING_FILES_MAX_UPLOAD_BYTES / (1024 * 1024))} MB.`,
      });
    }

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const http = yield* HttpClient.HttpClient;
    const stagingDir = input.tempDir ?? NodeOS.tmpdir();
    if (input.tempDir !== undefined) {
      yield* fs
        .makeDirectory(stagingDir, { recursive: true, mode: 0o700 })
        .pipe(
          Effect.mapError((cause) =>
            tempWriteError(cause, "Could not prepare copy staging folder."),
          ),
        );
    }
    const tempId = bytesToHex(randomBytes(12));
    const tempPath = path.join(stagingDir, `ping-copy-${tempId}.part`);

    return yield* Effect.gen(function* () {
      const hash = NodeCrypto.createHash("sha256");
      let size = 0;
      let tooLarge = false;

      yield* Stream.run(
        downloaded.stream.pipe(
          Stream.takeWhile((chunk) => {
            size += chunk.byteLength;
            if (size > PING_FILES_MAX_UPLOAD_BYTES) {
              tooLarge = true;
              return false;
            }
            hash.update(chunk);
            return true;
          }),
        ),
        fs.sink(tempPath, { flag: "wx", mode: 0o600 }),
      ).pipe(
        Effect.mapError((cause) =>
          isDiskFullError(cause)
            ? tempWriteError(cause, "Not enough disk space for this file.")
            : blossomUnreachable(),
        ),
      );

      if (tooLarge) {
        return yield* new TeamRelayError({
          reason: "too-large",
          detail: `Files are at most ${Math.floor(PING_FILES_MAX_UPLOAD_BYTES / (1024 * 1024))} MB.`,
        });
      }
      const digest = hash.digest("hex");
      if (digest !== input.sha256) {
        return yield* new TeamRelayError({
          reason: "failed",
          detail: "The downloaded file did not match its hash.",
        });
      }
      const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      const contentType = input.mime.trim() || downloaded.mime || "application/octet-stream";
      const fileBlob = yield* Effect.tryPromise({
        try: () => NodeFS.openAsBlob(tempPath, { type: contentType }),
        catch: () =>
          new TeamRelayError({
            reason: "failed",
            detail: "Could not open the staged file copy.",
          }),
      });
      const response = yield* http
        .execute(
          HttpClientRequest.put(
            new URL("/upload", blossomEndpoint(input.relayUrl)).toString(),
          ).pipe(
            HttpClientRequest.setHeader(
              "authorization",
              blossomAuthorization(
                input.secretKey,
                "upload",
                digest,
                now,
                input.destinationGroupId,
              ),
            ),
            HttpClientRequest.setBody(HttpBody.raw(fileBlob, { contentType })),
          ),
        )
        .pipe(Effect.timeout(UPLOAD_TIMEOUT), Effect.mapError(blossomUnreachable));
      if (response.status !== 200) return yield* blossomFailure(response);
      const uploaded = yield* response.json.pipe(
        Effect.flatMap(decodeUpload),
        Effect.tapError((cause) =>
          Effect.logDebug("Unexpected Blossom upload response.", { cause }),
        ),
        Effect.mapError(
          () =>
            new TeamRelayError({
              reason: "failed",
              detail: "The relay returned an unexpected upload response.",
            }),
        ),
      );
      return { sha256: uploaded.sha256, size: uploaded.size };
    }).pipe(
      Effect.ensuring(
        fs.remove(tempPath, { force: true }).pipe(Effect.orElseSucceed(() => undefined)),
      ),
    );
  },
);
