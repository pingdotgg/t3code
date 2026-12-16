import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE,
  PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE,
  PreviewStreamHostSetup,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  HttpPlatform,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
  Multipart,
} from "effect/http";
import * as Socket from "effect/socket/Socket";

import { authenticateMediaRequest, failEnvironmentInternal } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { assetResponseHeaders } from "../http.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as PreviewBrowserHost from "./PreviewBrowserHost.ts";
import { makePreviewFrameWindow } from "./PreviewFrameWindow.ts";
import * as ServerBrowser from "./ServerBrowser.ts";
import { requestUrl } from "../requestUrl.ts";

const PREVIEW_STREAM_ROUTE_PREFIX = "/api/preview-stream";
const TAB_GONE_CODE = 4404;

const DEFAULT_QUALITY = 70;
// EXPERIMENT (opt-in `video` param): the encoder's source frames never leave the machine.
const VIDEO_SOURCE_QUALITY = 90;
const DEFAULT_VIDEO_BITRATE = 1_000_000;
const MAX_VIDEO_BITRATE = 20_000_000;
// After motion, a still sharpens the picture once frames stop; a caret blink stays far below.
const VIDEO_SETTLE = "250 millis";
const VIDEO_SETTLE_MS = 250;
const VIDEO_STILL_AFTER_BYTES = 16 * 1024;
const VIDEO_SETTLE_ATTEMPTS = 4;
// After 30 s of scrolling a text page, a fresh encoder's key frame at 4 Mbps was 70 KB at 41.8 dB,
// against 108 KB at 39.2 dB for the q70 JPEG still it replaces.
const VIDEO_STILL_BITRATE = 4_000_000;
const MAX_SOCKET_BUFFER_BYTES = 8 * 1024 * 1024;
const LATENCY_PROBE = new Uint8Array(0);
const textDecoder = new TextDecoder();

const MAX_FRAME_WIDTH = 7680;
const MAX_FRAME_HEIGHT = 4320;
const FRAME_CAP_SUPPORTED = JSON.stringify({ type: "frameCapSupported" });

const intValue = (raw: unknown, fallback: number, max: number) => {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.min(Math.round(value), max) : fallback;
};

const intParam = (params: URLSearchParams, name: string, fallback: number, max: number) =>
  intValue(params.get(name), fallback, max);

type Frame = Extract<ServerBrowser.ServerBrowserViewerOutput, { readonly _tag: "frame" }>;

const isAck = (message: unknown) =>
  typeof message === "object" && message !== null && "type" in message && message.type === "ack";

const isPause = (message: unknown) =>
  typeof message === "object" && message !== null && "type" in message && message.type === "pause";

const isKeyFrameRequest = (message: unknown) =>
  typeof message === "object" &&
  message !== null &&
  "type" in message &&
  message.type === "keyFrame";

const isResume = (message: unknown) =>
  typeof message === "object" && message !== null && "type" in message && message.type === "resume";

const asFrameCap = (message: unknown) =>
  typeof message === "object" &&
  message !== null &&
  "type" in message &&
  message.type === "frameCap" &&
  "maxWidth" in message &&
  "maxHeight" in message
    ? {
        maxWidth: intValue(message.maxWidth, 0, MAX_FRAME_WIDTH),
        maxHeight: intValue(message.maxHeight, 0, MAX_FRAME_HEIGHT),
      }
    : null;

const parseMessage = (chunk: Uint8Array | string): unknown => {
  try {
    return JSON.parse(typeof chunk === "string" ? chunk : textDecoder.decode(chunk));
  } catch {
    return null;
  }
};

// Request middleware owns tracing, including long-lived WebSocket sessions.
const makeHandler = Effect.fnUntraced(function* (browser: ServerBrowser.ServerBrowser["Service"]) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url)) return HttpServerResponse.text("Bad Request", { status: 400 });
  if (url.value.pathname === `${PREVIEW_STREAM_ROUTE_PREFIX}/download`) {
    return yield* serveDownload(browser, url.value.searchParams);
  }
  if (url.value.pathname === `${PREVIEW_STREAM_ROUTE_PREFIX}/upload`) {
    return request.method === "POST"
      ? yield* receiveUpload(browser, url.value.searchParams)
      : HttpServerResponse.text("Method Not Allowed", { status: 405 });
  }
  if (
    url.value.pathname !== `${PREVIEW_STREAM_ROUTE_PREFIX}/ws` ||
    request.headers.upgrade?.toLowerCase() !== "websocket"
  ) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }
  const session = yield* authenticateMediaRequest(AuthOrchestrationReadScope);
  const params = url.value.searchParams;
  const canOperate =
    session.scopes.includes(AuthPreviewOperateScope) && params.get("interactive") !== "false";
  const paused = params.get("paused") === "true";
  const threadId = params.get("threadId") ?? "";
  const tabId = params.get("tabId") ?? "";
  if (threadId.length === 0 || tabId.length === 0) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }
  const sessions = yield* SessionStore.SessionStore;
  const wantsVideo = params.get("video") === "avc";
  const stream = Effect.scoped(
    Effect.gen(function* () {
      const bitrates = {
        motion: intParam(params, "videoBitrate", DEFAULT_VIDEO_BITRATE, MAX_VIDEO_BITRATE),
        still: VIDEO_STILL_BITRATE,
      };
      const encoder =
        wantsVideo && browser.openVideoEncoder
          ? yield* browser.openVideoEncoder(bitrates).pipe(
              Effect.tap(() => Effect.logInfo("preview video stream", bitrates)),
              Effect.catchTags({
                ServerBrowserLaunchError: (error) =>
                  Effect.logWarning("preview video encoder unavailable; sending JPEG", {
                    cause: error.cause,
                  }).pipe(Effect.as(null)),
              }),
            )
          : null;
      const attached = yield* browser
        .attachViewer({
          threadId,
          tabId,
          canOperate,
          maxWidth: intParam(params, "maxWidth", 1280, MAX_FRAME_WIDTH),
          maxHeight: intParam(params, "maxHeight", 800, MAX_FRAME_HEIGHT),
          quality: intParam(
            params,
            "quality",
            encoder ? VIDEO_SOURCE_QUALITY : DEFAULT_QUALITY,
            100,
          ),
          ...(paused ? { paused: true } : {}),
          ...(encoder ? { video: true } : {}),
        })
        .pipe(
          Effect.map((viewer) => ({ _tag: "attached" as const, viewer })),
          Effect.catchTags({
            ServerBrowserTabNotFoundError: () => Effect.succeed({ _tag: "gone" as const }),
            ServerBrowserLaunchError: (error) => {
              const setup = hostSetup(error.cause);
              if (setup !== undefined) return Effect.succeed({ _tag: "hostSetup" as const, setup });
              return isBrowserUnavailable(error.cause)
                ? Effect.succeed({ _tag: "unavailable" as const, message: error.cause.message })
                : Effect.fail(error);
            },
          }),
        );
      const incoming = NodeHttpServerRequest.toIncomingMessage(request);
      // JPEGs are already compressed. Disabling deflate also keeps all
      // pending writes in the socket buffer we bound below, not a zlib queue.
      delete incoming.headers["sec-websocket-extensions"];
      const transport = incoming.socket;
      const socket = yield* request.upgrade;
      const reader = yield* socket.reader;
      const writer = yield* socket.writer;
      // A refused upgrade reads as an auth failure to ticket clients, so a
      // missing tab is a close code they stop on.
      const gone = writer.write(new Socket.CloseEvent(TAB_GONE_CODE, "tab closed"));
      if (attached._tag === "gone") {
        yield* gone;
        return HttpServerResponse.empty();
      }
      if (attached._tag === "hostSetup") {
        yield* writer.write(encodeJson({ type: "hostSetup", ...attached.setup }));
        yield* writer.write(
          new Socket.CloseEvent(PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE, closeReason(attached.setup)),
        );
        return HttpServerResponse.empty();
      }
      if (attached._tag === "unavailable") {
        yield* writer.write(encodeJson({ type: "unavailable", message: attached.message }));
        yield* writer.write(
          new Socket.CloseEvent(
            PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE,
            Buffer.byteLength(attached.message) <= 123
              ? attached.message
              : "T3's headless browser is not available.",
          ),
        );
        return HttpServerResponse.empty();
      }
      const viewer = attached.viewer;
      // `write` returns once the frame is queued, so the viewer's `ack` messages say when
      // the link is done with it. One frame is on the wire and only the newest waits behind
      // it, so replies never queue behind stale images on a slow link. Only a link measured
      // as fast carries several unacked frames.
      const window = makePreviewFrameWindow();
      let streamPaused = paused;
      let pending: Frame | null = null;
      // Chromium's ack for each unacked frame, or null once it has been released.
      const held: Array<Effect.Effect<void> | null> = [];
      const disconnectSlowViewer = Effect.sync(() => transport.destroy()).pipe(
        Effect.andThen(Effect.interrupt),
      );
      const writeAll = (messages: Parameters<typeof writer.writeAll>[0]) =>
        Effect.suspend(() => {
          let bytes = 0;
          for (const data of messages) {
            bytes += (typeof data === "string" ? Buffer.byteLength(data) : data.byteLength) + 14;
          }
          if (transport.writableLength + bytes > MAX_SOCKET_BUFFER_BYTES) {
            return disconnectSlowViewer;
          }
          return writer.writeAll(messages);
        });
      const write = (data: Uint8Array | string) => writeAll([data]);
      // Clients older servers never told this keep reconnecting to change the cap.
      yield* write(FRAME_CAP_SUPPORTED);
      // Video frames depend on the ones before them, so encoding and writing keep one order.
      // A first byte of 1 (key) or 0 (delta) tells them from JPEGs, which start with 0xFF.
      const videoGate = yield* Semaphore.make(1);
      let announcedVideo = "";
      let wantKeyFrame = true;
      let bytesSinceStill = 0;
      let lastSent: Uint8Array | null = null;
      let sentGeneration = 0;
      let lastCaptureAt = 0;
      const toWire = (jpeg: Uint8Array, still: boolean): Effect.Effect<Uint8Array> =>
        encoder === null
          ? Effect.succeed(jpeg)
          : Effect.tryPromise({
              try: () => encoder.encode(jpeg, { keyFrame: wantKeyFrame, still }),
              catch: (cause) => new ServerBrowser.ServerBrowserLaunchError({ cause }),
            }).pipe(
              Effect.flatMap((encoded) => {
                // An empty message keeps acks matched to sends when nothing was encoded.
                if (encoded === null) return Effect.succeed(LATENCY_PROBE);
                wantKeyFrame = false;
                bytesSinceStill = still ? 0 : bytesSinceStill + encoded.data.byteLength;
                const message = new Uint8Array(encoded.data.byteLength + 1);
                message[0] = encoded.key ? 1 : 0;
                message.set(encoded.data, 1);
                const { codec, width, height } = encoded;
                const config = JSON.stringify({ type: "video", codec, width, height });
                if (config === announcedVideo) return Effect.succeed(message);
                announcedVideo = config;
                return write(config).pipe(Effect.as(message));
              }),
              Effect.orElseSucceed(() => LATENCY_PROBE),
            );
      // Frames are frequent and share the session span.
      const settleLater = (
        generation: number,
        attempt: number,
      ): Effect.Effect<void, Socket.SocketError, Scope.Scope> =>
        Effect.sleep(VIDEO_SETTLE).pipe(
          Effect.andThen(Clock.currentTimeMillis),
          Effect.flatMap((now) => {
            const still = lastSent;
            if (
              generation !== sentGeneration ||
              still === null ||
              streamPaused ||
              pending !== null ||
              bytesSinceStill < VIDEO_STILL_AFTER_BYTES
            ) {
              return Effect.void;
            }
            // On a slow link Chromium waits for acks, so a gap in sends is not a still page.
            if (!window.canSend(now) || held.length > 0 || now - lastCaptureAt < VIDEO_SETTLE_MS) {
              return attempt < VIDEO_SETTLE_ATTEMPTS
                ? settleLater(generation, attempt + 1)
                : Effect.void;
            }
            return sendFrame({ _tag: "frame", data: still, ack: Effect.void }, now, true);
          }),
        );
      const sendFrame = Effect.fnUntraced(function* (frame: Frame, now: number, still = false) {
        // Viewers ack every binary message and cannot decode an empty one, so it paints
        // nothing and its ack times the link without an image on it.
        const probing = window.idle();
        if (probing) window.sent(now, true);
        window.sent(now, false);
        // On a fast link Chromium is released at once: waiting for the viewer would cap
        // capture at the frames Chromium leaves unacked per round trip.
        const release = window.fast();
        held.push(release ? null : frame.ack);
        // One write, so no other frame can come between the empty message and its image.
        const send = toWire(frame.data, still).pipe(
          Effect.flatMap((data) => writeAll(probing ? [LATENCY_PROBE, data] : [data])),
        );
        yield* encoder === null ? send : videoGate.withPermit(send);
        if (encoder !== null && !still) {
          lastSent = frame.data;
          yield* Effect.forkScoped(settleLater(++sentGeneration, 1).pipe(Effect.ignore));
        }
        if (release) yield* Effect.forkScoped(frame.ack);
      });
      const sendOutput = Effect.zip(Queue.take(viewer.output), Clock.currentTimeMillis).pipe(
        Effect.flatMap(([output, now]) => {
          switch (output._tag) {
            case "frame": {
              lastCaptureAt = now;
              if (streamPaused) {
                return Effect.forkScoped(output.ack).pipe(Effect.asVoid);
              }
              // A waiting frame is older, so a newer one replaces it and never follows it.
              const superseded = pending;
              const sending = window.canSend(now);
              pending = sending ? null : output;
              // Never sent, but Chromium still waits for its ack.
              return Effect.andThen(
                superseded ? Effect.forkScoped(superseded.ack) : Effect.void,
                sending ? sendFrame(output, now) : Effect.void,
              );
            }
            case "viewport":
            case "control":
            case "clipboard":
            case "download":
            case "fileChooser":
            case "fileChooserClosed":
            case "selectMenu":
            case "selectMenuClosed":
            case "popup":
            case "pointer":
            case "probe": {
              const { _tag: type, ...data } = output;
              return write(JSON.stringify({ type, ...data }));
            }
            case "gone":
              return gone.pipe(Effect.andThen(Effect.interrupt));
            case "reconnect":
              return writer
                .write(new Socket.CloseEvent(1012, "reconnect"))
                .pipe(Effect.andThen(Effect.interrupt));
          }
        }),
      );
      // Incoming messages share the session span; frame acknowledgements are frequent.
      const receive = Effect.fnUntraced(function* (chunk: Uint8Array | string) {
        const message = parseMessage(chunk);
        if (isPause(message) || isResume(message)) {
          const nextPaused = isPause(message);
          streamPaused = nextPaused;
          const dropped = nextPaused ? pending : null;
          if (nextPaused) pending = null;
          return yield* Effect.andThen(
            dropped ? Effect.forkScoped(dropped.ack) : Effect.void,
            viewer.setPaused(nextPaused).pipe(Effect.forkScoped, Effect.asVoid),
          );
        }
        const frameCap = asFrameCap(message);
        if (frameCap !== null) {
          if (frameCap.maxWidth === 0 || frameCap.maxHeight === 0) return;
          return yield* viewer
            .setFrameCap(frameCap.maxWidth, frameCap.maxHeight)
            .pipe(Effect.forkScoped, Effect.asVoid);
        }
        if (isKeyFrameRequest(message)) {
          wantKeyFrame = true;
          return;
        }
        // Ownership serializes actions in the service. Keep reading so dialog
        // replies and takeover can unblock an action already waiting on the page.
        if (!isAck(message))
          return yield* canOperate
            ? viewer.input(message).pipe(Effect.forkScoped, Effect.asVoid)
            : Effect.void;
        const now = yield* Clock.currentTimeMillis;
        const ack = window.acked(now) === "frame" ? held.shift() : null;
        const next = !streamPaused && window.canSend(now) ? pending : null;
        if (next !== null) pending = null;
        // Forked: Chromium acks are paced and must not hold up input.
        return yield* Effect.andThen(
          ack ? Effect.forkScoped(ack) : Effect.void,
          next ? sendFrame(next, now) : Effect.void,
        );
      });
      const receiveInput = reader.pull.pipe(
        Effect.flatMap((chunks) => Effect.forEach(chunks, receive, { discard: true })),
      );
      return yield* Effect.raceFirst(Effect.forever(sendOutput), Effect.forever(receiveInput)).pipe(
        Effect.onInterrupt(() => Effect.sync(() => transport.destroy())),
      );
    }),
  ).pipe(
    Effect.catchTags({
      ServerBrowserLaunchError: (error) =>
        Effect.logWarning("server preview browser failed to start", { cause: error.cause }).pipe(
          Effect.as(HttpServerResponse.text("Service Unavailable", { status: 503 })),
        ),
    }),
    Effect.orElseSucceed(() => HttpServerResponse.empty()),
  );
  return yield* Effect.raceFirst(
    stream,
    sessions.awaitInvalidation(session.sessionId).pipe(
      Effect.as(HttpServerResponse.empty()),
      Effect.catchTags({
        SessionCredentialVerificationError: (error) =>
          failEnvironmentInternal("internal_error", error),
      }),
    ),
  );
});

const hostSetup = (cause: unknown): PreviewStreamHostSetup | undefined =>
  isSandboxError(cause)
    ? { need: "sandbox", command: cause.setupCommand }
    : isLibrariesError(cause)
      ? { need: "libraries", command: cause.setupCommand }
      : undefined;
const isSandboxError = Schema.is(PreviewBrowserHost.PreviewBrowserSandboxError);
const isLibrariesError = Schema.is(PreviewBrowserHost.PreviewBrowserLibrariesError);
const isBrowserUnavailable = Schema.is(
  Schema.Union([
    PreviewBrowser.PreviewBrowserInstallError,
    PreviewBrowser.PreviewBrowserInstallingError,
    PreviewBrowser.PreviewBrowserUnsupportedError,
  ]),
);
const encodeHostSetup = Schema.encodeSync(Schema.fromJsonString(PreviewStreamHostSetup));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
// ws throws on a close reason over 123 bytes; the full command goes ahead as a message.
const closeReason = (setup: PreviewStreamHostSetup) => {
  const reason = encodeHostSetup(setup);
  return Buffer.byteLength(reason) <= 123
    ? reason
    : encodeHostSetup({ need: setup.need, command: "sudo npx t3 browser setup" });
};

// The request span already covers this download route.
const serveDownload = Effect.fnUntraced(function* (
  browser: ServerBrowser.ServerBrowser["Service"],
  params: URLSearchParams,
) {
  yield* authenticateMediaRequest(AuthOrchestrationReadScope);
  const download = yield* browser.openDownload({
    threadId: params.get("threadId") ?? "",
    tabId: params.get("tabId") ?? "",
    downloadId: params.get("id") ?? "",
  });
  if (Option.isNone(download)) return HttpServerResponse.text("Not Found", { status: 404 });
  return yield* HttpServerResponse.file(download.value.path, {
    headers: assetResponseHeaders(download.value.path, {
      download: true,
      fileName: download.value.fileName,
    }),
  });
});

const UPLOAD_MAX_FILE_BYTES = 100 * 1024 * 1024;
const UPLOAD_MAX_FILES = 20;

// The request span already covers this upload route.
const receiveUpload = Effect.fnUntraced(
  function* (browser: ServerBrowser.ServerBrowser["Service"], params: URLSearchParams) {
    yield* authenticateMediaRequest(AuthPreviewOperateScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const fs = yield* FileSystem.FileSystem;
    const parts = yield* request.multipart.pipe(
      Effect.provideContext(
        Multipart.limitsServices({
          maxParts: UPLOAD_MAX_FILES,
          maxFileSize: UPLOAD_MAX_FILE_BYTES,
          maxTotalSize: UPLOAD_MAX_FILE_BYTES,
          // By default a JSON part is read as a field, which would drop an uploaded `.json` file.
          fieldMimeTypes: [],
        }),
      ),
    );
    const files = yield* Effect.forEach(
      Object.values(parts).flatMap((value) =>
        Array.isArray(value) ? value.filter(Multipart.isPersistedFile) : [],
      ),
      (file) =>
        fs.readFile(file.path).pipe(
          Effect.map((bytes) => ({
            name: file.name,
            mimeType: file.contentType,
            buffer: Buffer.from(bytes),
          })),
        ),
    );
    const answered = yield* browser.answerFileChooser({
      threadId: params.get("threadId") ?? "",
      tabId: params.get("tabId") ?? "",
      chooserId: params.get("chooser") ?? "",
      files,
    });
    return answered
      ? HttpServerResponse.empty({ status: 204 })
      : HttpServerResponse.text("The page's file picker is no longer open.", { status: 409 });
  },
  (effect, _browser, _params) => effect.pipe(Effect.scoped),
);

export const routeLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const browser = yield* ServerBrowser.ServerBrowser;
    const platform = yield* Effect.context<
      HttpPlatform.HttpPlatform | FileSystem.FileSystem | Path.Path
    >();
    const handler = makeHandler(browser).pipe(Effect.provideContext(platform));
    yield* router.add("GET", `${PREVIEW_STREAM_ROUTE_PREFIX}/*`, handler);
    yield* router.add("POST", `${PREVIEW_STREAM_ROUTE_PREFIX}/upload`, handler);
  }),
);
