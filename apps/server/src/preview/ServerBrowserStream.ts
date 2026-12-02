import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE,
  PreviewStreamHostSetup,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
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
import * as PreviewBrowserHost from "./PreviewBrowserHost.ts";
import * as ServerBrowser from "./ServerBrowser.ts";
import { requestUrl } from "../requestUrl.ts";

const PREVIEW_STREAM_ROUTE_PREFIX = "/api/preview-stream";
const TAB_GONE_CODE = 4404;

const DEFAULT_QUALITY = 70;
const MAX_IN_FLIGHT_FRAMES = 6;
const PIPELINE_SOCKET_BUFFER_BYTES = 256 * 1024;
const QUEUING_DELAY_MS = 50;
const CONTROL_DELAY_BUDGET_MS = 100;
const RATE_WINDOW_MS = 2_000;
const MAX_SOCKET_BUFFER_BYTES = 8 * 1024 * 1024;
const textDecoder = new TextDecoder();

const intParam = (params: URLSearchParams, name: string, fallback: number, max: number) => {
  const value = Number(params.get(name));
  return Number.isFinite(value) && value > 0 ? Math.min(Math.round(value), max) : fallback;
};

type Frame = Extract<ServerBrowser.ServerBrowserViewerOutput, { readonly _tag: "frame" }>;

const isAck = (message: unknown) =>
  typeof message === "object" && message !== null && "type" in message && message.type === "ack";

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
  const maxWindow = intParam(params, "window", 1, MAX_IN_FLIGHT_FRAMES);
  const threadId = params.get("threadId") ?? "";
  const tabId = params.get("tabId") ?? "";
  if (threadId.length === 0 || tabId.length === 0) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }
  const sessions = yield* SessionStore.SessionStore;
  const stream = Effect.scoped(
    Effect.gen(function* () {
      const attached = yield* browser
        .attachViewer({
          threadId,
          tabId,
          canOperate,
          maxWidth: intParam(params, "maxWidth", 1280, 7680),
          maxHeight: intParam(params, "maxHeight", 800, 4320),
          quality: intParam(params, "quality", DEFAULT_QUALITY, 100),
        })
        .pipe(
          Effect.map((viewer) => ({ _tag: "attached" as const, viewer })),
          Effect.catchTags({
            ServerBrowserTabNotFoundError: () => Effect.succeed({ _tag: "gone" as const }),
            ServerBrowserLaunchError: (error) => {
              const setup = hostSetup(error.cause);
              return setup === undefined
                ? Effect.fail(error)
                : Effect.succeed({ _tag: "hostSetup" as const, setup });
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
      const viewer = attached.viewer;
      // Flow control follows the viewer's `ack`s: one frame may always be on the wire, and a
      // pipelined viewer adds frames only while their bytes drain within CONTROL_DELAY_BUDGET_MS
      // at the measured delivery rate, so replies never wait long behind stale images.
      interface InFlightFrame {
        ack: Effect.Effect<void> | null;
        readonly bytes: number;
        readonly sentAt: number;
        readonly queued: boolean;
        readonly deliveredAtSend: number;
        readonly deliveredTimeAtSend: number;
      }
      const inFlight: Array<InFlightFrame> = [];
      let pending: Frame | null = null;
      let delivered = 0;
      let deliveredAt = yield* Clock.currentTimeMillis;
      let baselineRttMs = Number.POSITIVE_INFINITY;
      // Delivery-rate samples (bytes/ms) never exceed what the link carried, so the recent maximum is a safe estimate.
      let rateSamples: Array<{ readonly at: number; readonly rate: number }> = [];
      const canSend = (bytes: number) => {
        if (inFlight.length === 0) return true;
        if (inFlight.length >= maxWindow) return false;
        if (transport.writableLength > PIPELINE_SOCKET_BUFFER_BYTES) return false;
        let extra = bytes;
        for (let index = 1; index < inFlight.length; index += 1) extra += inFlight[index]!.bytes;
        const rate = rateSamples.reduce((max, sample) => Math.max(max, sample.rate), 0);
        return extra <= rate * CONTROL_DELAY_BUDGET_MS;
      };
      const disconnectSlowViewer = Effect.sync(() => transport.destroy()).pipe(
        Effect.andThen(Effect.interrupt),
      );
      const write = (data: Uint8Array | string) =>
        Effect.suspend(() => {
          const bytes = typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
          if (transport.writableLength + bytes + 14 > MAX_SOCKET_BUFFER_BYTES) {
            return disconnectSlowViewer;
          }
          return writer.write(data);
        });
      // Untraced: runs per frame inside the stream's request span.
      const sendFrame = Effect.fnUntraced(function* (frame: Frame) {
        const sentAt = yield* Clock.currentTimeMillis;
        const bytes = frame.data.byteLength;
        const queued = inFlight.length > 0;
        const entry: InFlightFrame = {
          ack: frame.ack,
          bytes,
          sentAt,
          queued,
          deliveredAtSend: delivered,
          deliveredTimeAtSend: deliveredAt,
        };
        inFlight.push(entry);
        // Let Chromium paint the next frame now when one of this size could follow it.
        const ackOnWrite = canSend(bytes);
        if (ackOnWrite) entry.ack = null;
        yield* write(frame.data);
        if (ackOnWrite) yield* Effect.forkScoped(frame.ack);
      });
      const sendOutput = Queue.take(viewer.output).pipe(
        Effect.flatMap((output) => {
          switch (output._tag) {
            case "frame": {
              if (canSend(output.data.byteLength)) return sendFrame(output);
              const superseded = pending;
              pending = output;
              // Never sent, but Chromium still waits for its ack.
              return superseded ? Effect.forkScoped(superseded.ack) : Effect.void;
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
        // Ownership serializes actions in the service. Keep reading so dialog
        // replies and takeover can unblock an action already waiting on the page.
        if (!isAck(message))
          return yield* canOperate
            ? viewer.input(message).pipe(Effect.forkScoped, Effect.asVoid)
            : Effect.void;
        const finished = inFlight.shift();
        if (finished && maxWindow > 1) {
          const now = yield* Clock.currentTimeMillis;
          delivered += finished.bytes;
          deliveredAt = now;
          const rttMs = Math.max(0, now - finished.sentAt);
          // BBR-style sample: bytes delivered since this frame left, over the longer of its send and ack intervals.
          const intervalMs = Math.max(1, rttMs, now - finished.deliveredTimeAtSend);
          const sample = { at: now, rate: (delivered - finished.deliveredAtSend) / intervalMs };
          // Frames sent onto an empty wire refresh the unqueued RTT baseline without resetting into a standing queue.
          if (!finished.queued || rttMs < baselineRttMs) baselineRttMs = rttMs;
          const congested =
            transport.writableLength > PIPELINE_SOCKET_BUFFER_BYTES ||
            rttMs - baselineRttMs > QUEUING_DELAY_MS;
          rateSamples = congested
            ? [sample]
            : [...rateSamples.filter((old) => now - old.at < RATE_WINDOW_MS), sample];
        }
        const acks: Array<Effect.Effect<void>> = [];
        if (finished?.ack) acks.push(finished.ack);
        if (finished && canSend(finished.bytes)) {
          for (const entry of inFlight) {
            if (entry.ack === null) continue;
            acks.push(entry.ack);
            entry.ack = null;
          }
        }
        const next = pending !== null && canSend(pending.data.byteLength) ? pending : null;
        if (next !== null) pending = null;
        // Forked: Chromium acks are paced and must not hold up input.
        yield* Effect.forEach(acks, (ack) => Effect.forkScoped(ack), { discard: true });
        if (next !== null) yield* sendFrame(next);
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
