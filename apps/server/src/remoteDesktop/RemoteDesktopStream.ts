import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import {
  DESKTOP_STREAM_SUPERSEDED_CLOSE_CODE,
  PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE,
} from "@t3tools/contracts/preview";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import { authenticateMediaRequest, failEnvironmentInternal } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { makePreviewFrameWindow } from "../preview/PreviewFrameWindow.ts";
import {
  DEFAULT_FRAME_HEIGHT,
  DEFAULT_FRAME_WIDTH,
  FRAME_CAP_SUPPORTED,
  LATENCY_PROBE,
  MAX_FRAME_HEIGHT,
  MAX_FRAME_WIDTH,
  asFrameCap,
  intParam,
  isAck,
  makeBoundedWriter,
  parseMessage,
} from "../preview/previewStreamWire.ts";
import { requestUrl } from "../requestUrl.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as RemoteDesktopHost from "./RemoteDesktopHost.ts";

const DESKTOP_STREAM_ROUTE = "/api/desktop-stream/ws";

const TURNED_OFF = "Remote desktop is turned off on this host.";
const HELPER_STOPPED = "The remote desktop helper stopped.";
// A close reason holds 123 bytes. The full reason goes ahead of it as a message.
const closeReason = (message: string) =>
  Buffer.byteLength(message) <= 123 ? message : "Remote desktop is unavailable.";
// There is no tab to share, so whoever is connected has control and no dialog to answer.
const CONTROL = JSON.stringify({
  type: "control",
  canOperate: true,
  controller: "you",
  generation: 1,
  dialog: null,
});
// A viewer acks every binary message. One that leaves a message unanswered this long is gone
// (a suspended app, a dead route), and the helper may be holding a key down for it. With a
// check every second, a still screen included, that is at most six seconds after its last ack.
const KEEPALIVE_INTERVAL = Duration.seconds(1);
const VIEWER_TIMEOUT_MS = 5_000;
const NOTICE_TIMEOUT = Duration.seconds(1);

const decodeCommand = Schema.decodeUnknownOption(RemoteDesktopHost.RemoteDesktopCommand);

export const routeLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const host = yield* RemoteDesktopHost.RemoteDesktopHost;
    const settings = yield* ServerSettingsService;
    // One helper drives the desktop at a time. The next waits for the last to release its inputs.
    const helper = yield* Semaphore.make(1);
    let newestViewer: Deferred.Deferred<void> | null = null;

    // Request middleware owns tracing, including long-lived WebSocket sessions.
    const handler = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const url = requestUrl(request);
      if (Option.isNone(url) || request.headers.upgrade?.toLowerCase() !== "websocket") {
        return HttpServerResponse.text("Not Found", { status: 404 });
      }
      // The desktop is the OS user's whole session, so it takes what a terminal takes. Agents
      // and guests never hold a session with it: this is for a person at a client.
      const session = yield* authenticateMediaRequest(AuthTerminalOperateScope);
      const sessions = yield* SessionStore.SessionStore;
      const params = url.value.searchParams;
      const paused = params.get("paused") === "true";
      const stream = Effect.scoped(
        Effect.gen(function* () {
          // Subscribed before the setting is read, so a switch-off in between is not missed.
          const changes = yield* settings.subscribeChanges;
          // Unreadable settings fail closed.
          const enabled = yield* settings.getSettings.pipe(
            Effect.map((current) => current.remoteDesktop),
            Effect.orElseSucceed(() => false),
          );
          const incoming = NodeHttpServerRequest.toIncomingMessage(request);
          // JPEGs are already compressed. Disabling deflate also keeps all
          // pending writes in the socket buffer bounded below, not a zlib queue.
          delete incoming.headers["sec-websocket-extensions"];
          const transport = incoming.socket;
          const socket = yield* request.upgrade;
          const reader = yield* socket.reader;
          const writer = yield* socket.writer;
          // A refused upgrade reads as an auth failure to ticket clients, so these are close
          // codes they stop on.
          const close = (code: number, reason: string) =>
            writer.write(new Socket.CloseEvent(code, reason));
          // A message can wait for the socket to drain, and a close cannot. Nothing that
          // stops the helper may wait on either: see `notify`.
          const unavailable = (message: string) =>
            writer
              .write(JSON.stringify({ type: "unavailable", message }))
              .pipe(
                Effect.andThen(close(PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE, closeReason(message))),
              );
          if (!enabled) return yield* unavailable(TURNED_OFF);

          const superseded = yield* Deferred.make<void>();
          const previousViewer = newestViewer;
          newestViewer = superseded;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              if (newestViewer === superseded) newestViewer = null;
            }),
          );
          if (previousViewer !== null) yield* Deferred.succeed(previousViewer, undefined);

          const view = Effect.gen(function* () {
            const desktop = yield* host.open;
            const write = makeBoundedWriter(transport, writer);
            yield* write([FRAME_CAP_SUPPORTED, CONTROL]);
            // The helper captures nothing until it has a frame cap, so a viewer that connects
            // paused is paused first and costs no capture at all.
            if (paused) yield* desktop.send({ type: "pause" });
            yield* desktop.send({
              type: "frameCap",
              maxWidth: intParam(params, "maxWidth", DEFAULT_FRAME_WIDTH, MAX_FRAME_WIDTH),
              maxHeight: intParam(params, "maxHeight", DEFAULT_FRAME_HEIGHT, MAX_FRAME_HEIGHT),
            });
            // As in the browser stream: one frame is on the wire and only the newest waits
            // behind it, unless the link is measured as fast.
            const window = makePreviewFrameWindow();
            // Signalled by a new frame and by an ack, either of which can let the newest frame
            // go. Only `sendFrames` writes them, so input is never held up by a frame draining.
            const sendable = yield* Queue.sliding<void>(1);
            let streamPaused = paused;
            let newest: RemoteDesktopHost.RemoteDesktopFrame | null = null;
            let captured = false;
            let screenWidth = 0;
            let screenHeight = 0;
            let unackedSince: number | null = null;
            const collectFrames = Queue.take(desktop.frames).pipe(
              Effect.flatMap((frame) => {
                captured = true;
                // The helper stops capturing when told to pause; one frame may already be out.
                if (streamPaused) return Effect.void;
                newest = frame;
                return Queue.offer(sendable, undefined);
              }),
            );
            const sendFrames = Effect.zip(Queue.take(sendable), Clock.currentTimeMillis).pipe(
              Effect.flatMap(([, now]) => {
                const frame = newest;
                if (frame === null || streamPaused || !window.canSend(now)) return Effect.void;
                newest = null;
                const probing = window.idle();
                if (probing) window.sent(now, true);
                window.sent(now, false);
                unackedSince ??= now;
                // Pointer coordinates are in screen px, so the viewer learns the screen's size
                // ahead of the first frame of it.
                const resized = frame.width !== screenWidth || frame.height !== screenHeight;
                screenWidth = frame.width;
                screenHeight = frame.height;
                const messages = probing
                  ? ([LATENCY_PROBE, frame.data] as const)
                  : ([frame.data] as const);
                return write(
                  resized
                    ? [
                        JSON.stringify({
                          type: "viewport",
                          width: frame.width,
                          height: frame.height,
                        }),
                        ...messages,
                      ]
                    : messages,
                );
              }),
            );
            const receive = Effect.fnUntraced(function* (chunk: Uint8Array | string) {
              const message = parseMessage(chunk);
              if (isAck(message)) {
                const now = yield* Clock.currentTimeMillis;
                window.acked(now);
                unackedSince = window.idle() ? null : now;
                return yield* Queue.offer(sendable, undefined);
              }
              const frameCap = asFrameCap(message);
              if (frameCap !== null) {
                if (frameCap.maxWidth === 0 || frameCap.maxHeight === 0) return;
                return yield* desktop.send({ type: "frameCap", ...frameCap });
              }
              const command = decodeCommand(message);
              if (Option.isNone(command)) return;
              if (command.value.type === "pause" || command.value.type === "resume") {
                streamPaused = command.value.type === "pause";
                if (streamPaused) newest = null;
              }
              yield* desktop.send(command.value);
            });
            const receiveInput = reader.pull.pipe(
              Effect.flatMap((chunks) => Effect.forEach(chunks, receive, { discard: true })),
            );
            const viewerGone = Effect.gen(function* () {
              while (true) {
                yield* Effect.sleep(KEEPALIVE_INTERVAL);
                const now = yield* Clock.currentTimeMillis;
                if (unackedSince !== null && now - unackedSince >= VIEWER_TIMEOUT_MS) return;
                // A still screen sends nothing to ack, so an empty message stands in for a frame.
                if (!window.idle()) continue;
                window.sent(now, true);
                unackedSince = now;
                yield* write([LATENCY_PROBE]);
              }
            });
            // What to tell the viewer once the helper is down, if it is still there to tell.
            return yield* Effect.raceAllFirst([
              Effect.forever(collectFrames),
              Effect.forever(sendFrames),
              Effect.forever(receiveInput),
              desktop.ended.pipe(
                Effect.map((reason) =>
                  unavailable(
                    // A helper that ends before its first frame never reached the desktop.
                    reason ?? (captured ? HELPER_STOPPED : RemoteDesktopHost.NO_DESKTOP_SESSION),
                  ),
                ),
              ),
              viewerGone.pipe(Effect.as(Effect.sync(() => transport.destroy()))),
            ]);
          }).pipe(
            Effect.scoped,
            Effect.catchTags({
              RemoteDesktopUnavailableError: (error) =>
                Effect.logWarning("remote desktop is unavailable", {
                  reason: error.reason,
                  cause: error.cause,
                }).pipe(Effect.as(unavailable(error.reason))),
            }),
          );
          const turnedOff = changes.pipe(
            Stream.filter((current) => !current.remoteDesktop),
            Stream.runHead,
            // A change stream that ends without switching the desktop off never does.
            Effect.flatMap((change) => (Option.isSome(change) ? Effect.void : Effect.never)),
          );
          // The viewer is told at once, on a fiber of its own: winning the race is what ends
          // the helper, and that must not wait for a socket that has stopped taking writes.
          const notify = (notice: Effect.Effect<void, Socket.SocketError>) =>
            Effect.forkScoped(Effect.ignore(notice));
          const notice = yield* Effect.raceAllFirst([
            helper.withPermits(1)(view).pipe(Effect.flatMap(notify)),
            Deferred.await(superseded).pipe(
              Effect.andThen(notify(close(DESKTOP_STREAM_SUPERSEDED_CLOSE_CODE, "superseded"))),
            ),
            turnedOff.pipe(Effect.andThen(notify(unavailable(TURNED_OFF)))),
          ]).pipe(Effect.onInterrupt(() => Effect.sync(() => transport.destroy())));
          // The helper is down by now. The socket closes with this scope either way.
          yield* Fiber.await(notice).pipe(Effect.timeoutOption(NOTICE_TIMEOUT));
        }),
      ).pipe(Effect.ignore, Effect.as(HttpServerResponse.empty()));
      // Revoking the session ends its view of the desktop, as it ends its RPC socket.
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

    yield* router.add("GET", DESKTOP_STREAM_ROUTE, handler);
  }),
);
