import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { AuthBrowserHostServeScope } from "@t3tools/contracts/auth";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BUILTIN_BROWSER_HOST_ID,
  EXTERNAL_BROWSER_MIN_PROTOCOL_VERSION,
  EXTERNAL_BROWSER_OUTDATED_CLOSE_CODE,
  EXTERNAL_BROWSER_PROTOCOL_VERSION,
  EXTERNAL_BROWSER_WS_ROUTE,
  type ExternalBrowserBindThreadInput,
  type ExternalBrowserEvent,
  ExternalBrowserHostNotConnectedError,
  type ExternalBrowserHostSummary,
  type ExternalBrowserResolveOriginApprovalInput,
  type ExternalBrowserStateSnapshot,
  type ExternalBrowserThreadBinding,
  type ExternalBrowsersDisabledError,
  ExternalBrowserWsClientMessage,
  ExternalBrowserWsServerMessage,
  decodeExternalBrowserFrame,
  externalBrowserStreamId,
} from "@t3tools/contracts/externalBrowser";
import { PreviewTabId } from "@t3tools/contracts/preview";
import { PreviewAutomationOperation } from "@t3tools/contracts/previewAutomation";
import { DEV_PROXY_PEER_PORT_HEADER } from "@t3tools/shared/devProxy";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import { authenticateMediaRequest, failEnvironmentAuthInvalid } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { requestUrl } from "../requestUrl.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ExternalBrowserInstaller from "./ExternalBrowserInstaller.ts";
import * as SurfaceMediaHub from "../surface/SurfaceMediaHub.ts";
import {
  externalBrowsersEnabledChanges,
  requireExternalBrowsers,
  externalBrowsersEnabled,
} from "./externalBrowsersLab.ts";
import * as LocalBrowserApp from "./LocalBrowserApp.ts";

// A snapshot result may carry a screenshot; nothing else a browser sends comes close.
const MAX_INBOUND_FRAME_BYTES = 6 * 1024 * 1024;
// Every state frame is passed on to each subscribed client, so it stays small. The extension
// bounds what it sends to fit: its pending approvals, then as many agent tabs as there is room for.
const MAX_STATE_FRAME_BYTES = 64 * 1024;
// A picture of a tab, already scaled down by the browser. A larger one is not passed on.
const MAX_PICTURE_BYTES = 1024 * 1024;
// A page that rewrites its title many times a second costs each client a few snapshots a second.
const SNAPSHOT_INTERVAL = "250 millis";
// A browser that stops reading is cut off at either bound instead of growing server memory.
const MAX_SOCKET_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_QUEUED_MESSAGES = 256;
const HELLO_TIMEOUT = "10 seconds";
// Also what keeps an extension's service worker alive, which the browser stops after 30 idle seconds.
const HEARTBEAT_INTERVAL = "10 seconds";
const HEARTBEAT_STALE_MS = 22_000;
// "Going away": the pairing still stands, so the extension keeps it and dials again later.
const TURNED_OFF_CLOSE_CODE = 1001;
// Lets a close frame flush before the transport goes, so the extension sees the code.
const CLOSE_GRACE = "150 millis";
const textDecoder = new TextDecoder();

const isKnownOperation = Schema.is(PreviewAutomationOperation);

const decodeClientMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(ExternalBrowserWsClientMessage),
);
const encodeServerMessage = Schema.encodeSync(
  Schema.fromJsonString(ExternalBrowserWsServerMessage),
);

class ExternalBrowserSocketRejected extends Schema.TaggedError<ExternalBrowserSocketRejected>()(
  "ExternalBrowserSocketRejected",
  {
    reason: Schema.Literals([
      "frame_too_large",
      "unsupported_protocol_version",
      "hello_timeout",
      "heartbeat_timeout",
      "browser_too_slow",
    ]),
  },
) {}

/** The way out to one browser: a bounded queue its socket drains, and the socket's kill switch. */
interface Link {
  readonly outbound: Queue.Queue<ExternalBrowserWsServerMessage>;
  readonly close: () => void;
}

interface ConnectedHost extends ExternalBrowserHostSummary, Link {
  readonly connectionId: string;
}

const send = (link: Link, message: ExternalBrowserWsServerMessage) =>
  Queue.offer(link.outbound, message).pipe(
    Effect.flatMap((queued) => (queued ? Effect.void : Effect.sync(link.close))),
  );

const toSummary = ({
  outbound: _outbound,
  close: _close,
  connectionId: _connectionId,
  ...summary
}: ConnectedHost): ExternalBrowserHostSummary => summary;

const toSnapshot = (
  hosts: ReadonlyMap<string, ConnectedHost>,
  paired: ReadonlyArray<PreviewAutomationBroker.PairedExternalBrowser>,
  threadBindings: ReadonlyArray<ExternalBrowserThreadBinding>,
): ExternalBrowserStateSnapshot => ({
  hosts: Array.from(hosts.values(), toSummary),
  // What the sockets here say wins, so a browser is never both connected and offline.
  offlineHosts: paired.flatMap(
    ({ environmentId: _environmentId, connected: _connected, ...host }) =>
      hosts.has(host.clientId) ? [] : [host],
  ),
  threadBindings,
});

const EMPTY_SNAPSHOT: ExternalBrowserStateSnapshot = {
  hosts: [],
  offlineHosts: [],
  threadBindings: [],
};

const withResponseUrl = (result: unknown, url: string | undefined): unknown =>
  url === undefined ||
  typeof result !== "object" ||
  result === null ||
  Array.isArray(result) ||
  ("url" in result && typeof result.url === "string")
    ? result
    : { ...result, url };

export class ExternalBrowserGateway extends Context.Service<
  ExternalBrowserGateway,
  {
    /** Empty while Labs has the user's browsers off, as `events` is. */
    readonly snapshot: Effect.Effect<ExternalBrowserStateSnapshot>;
    /**
     * The current snapshot, then the latest one after a browser or a binding changes. Changes
     * that come close together arrive as one snapshot.
     */
    readonly events: Stream.Stream<ExternalBrowserEvent>;
    /** Choosing the built-in preview works while Labs has the user's browsers off too. */
    readonly bindThread: (
      input: ExternalBrowserBindThreadInput,
    ) => Effect.Effect<void, ExternalBrowserHostNotConnectedError | ExternalBrowsersDisabledError>;
    /** Forgets the browser of a thread that is gone. */
    readonly clearThread: (threadId: ThreadId) => Effect.Effect<void>;
    /**
     * Unbinds every thread from the browsers whose session is not among the active ones, and
     * forgets those browsers. Their ids came from their session, so they can never connect again;
     * a browser that is only offline stays bound and listed.
     */
    readonly forgetEndedSessions: <E, R>(
      listActive: Effect.Effect<ReadonlyArray<string>, E, R>,
    ) => Effect.Effect<void, never, R>;
    readonly resolveOriginApproval: (
      input: ExternalBrowserResolveOriginApprovalInput,
    ) => Effect.Effect<void, ExternalBrowserHostNotConnectedError | ExternalBrowsersDisabledError>;
    /**
     * Runs until the browser's socket ends, which turning the user's browsers off in Labs does at
     * once; `sessionId` is the paired session it came in on.
     */
    readonly serveSocket: (input: {
      readonly sessionId: string;
      readonly socket: Socket.Socket;
      readonly destroyTransport: () => void;
      readonly writableLength: () => number;
      /** The app on this machine that opened the socket, when the browser runs here. */
      readonly localAppName?: Effect.Effect<string | undefined>;
    }) => Effect.Effect<void>;
  }
>()("t3/preview/ExternalBrowserGateway") {}

const make = Effect.gen(function* () {
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const digest = yield* Digest.Digest;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const mediaHub = yield* SurfaceMediaHub.SurfaceMediaHub;
  const installer = yield* ExternalBrowserInstaller.ExternalBrowserInstaller;
  const settings = yield* ServerSettings.ServerSettingsService;
  const withSettings = Effect.provideService(ServerSettings.ServerSettingsService, settings);
  const enabled = withSettings(externalBrowsersEnabled);
  const requireEnabled = withSettings(requireExternalBrowsers);
  const enabledChanges = externalBrowsersEnabledChanges.pipe(
    Stream.provideService(ServerSettings.ServerSettingsService, settings),
  );
  const hosts = yield* SubscriptionRef.make<ReadonlyMap<string, ConnectedHost>>(new Map());

  const requireHost = Effect.fnUntraced(function* (clientId: string) {
    const host = (yield* SubscriptionRef.get(hosts)).get(clientId);
    return host ?? (yield* new ExternalBrowserHostNotConnectedError({ clientId }));
  });

  const bindThread: ExternalBrowserGateway["Service"]["bindThread"] = Effect.fn(
    "ExternalBrowserGateway.bindThread",
  )(function* (input) {
    if (input.clientId !== null) {
      yield* requireEnabled;
      yield* requireHost(input.clientId);
    }
    yield* broker.bindThread(input.threadId, input.clientId ?? BUILTIN_BROWSER_HOST_ID);
  });

  // Every browser of one session shares this start of its id, which is how a session that
  // ended finds the bindings to its browsers without any of them being connected.
  const sessionHostPrefix = Effect.fnUntraced(function* (sessionId: string) {
    const hash = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(sessionId));
    return `ext-${hash.slice(0, 16)}-`;
  });

  const forgetEndedSessions: ExternalBrowserGateway["Service"]["forgetEndedSessions"] = Effect.fn(
    "ExternalBrowserGateway.forgetEndedSessions",
  )(
    function* (listActive) {
      // Read before the sessions are: a browser that pairs meanwhile is in neither, and stays.
      const known = new Set(
        [...(yield* broker.listPairedHosts), ...(yield* broker.listThreadBindings)].map(
          ({ clientId }) => clientId,
        ),
      );
      if (known.size === 0) return;
      const prefixes = yield* Effect.forEach(yield* listActive, sessionHostPrefix);
      const isGone = (clientId: string) =>
        known.has(clientId) && !prefixes.some((prefix) => clientId.startsWith(prefix));
      yield* broker.forgetPairedHosts(isGone);
      yield* broker.unbindHosts(isGone);
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("external browsers were not checked against sessions", { cause }),
    ),
  );

  const clearThread: ExternalBrowserGateway["Service"]["clearThread"] = Effect.fn(
    "ExternalBrowserGateway.clearThread",
  )(function* (threadId) {
    yield* broker.bindThread(threadId, null);
  });

  const resolveOriginApproval: ExternalBrowserGateway["Service"]["resolveOriginApproval"] =
    Effect.fn("ExternalBrowserGateway.resolveOriginApproval")(function* (input) {
      yield* requireEnabled;
      yield* send(yield* requireHost(input.clientId), {
        type: "originDecision",
        approvalId: input.approvalId,
        decision: input.decision,
      });
    });

  const serveSocket: ExternalBrowserGateway["Service"]["serveSocket"] = Effect.fn(
    "ExternalBrowserGateway.serveSocket",
  )(
    function* ({ sessionId, socket, destroyTransport, writableLength, localAppName }) {
      const scope = yield* Effect.scope;
      const reader = yield* socket.reader;
      const writer = yield* socket.writer;
      const link: Link = {
        outbound: yield* Queue.dropping<ExternalBrowserWsServerMessage>(MAX_QUEUED_MESSAGES),
        close: destroyTransport,
      };
      const brokerGone = yield* Deferred.make<void>();
      let host: ConnectedHost | undefined;
      let lastState = "";
      let stateTooLarge = false;
      let lastSeenMs = yield* Clock.currentTimeMillis;
      // The browser captures a tab only while someone watches it. Each tab a thread has there
      // is listened on for viewers; `streaming` holds the ones the browser was asked to send.
      const watched = new Map<PreviewTabId, () => void>();
      const streaming = new Set<PreviewTabId>();
      const viewerChanges = yield* Queue.unbounded<{
        readonly tabId: PreviewTabId;
        readonly count: number;
      }>();
      const streamOf = (tabId: PreviewTabId) =>
        externalBrowserStreamId(host?.clientId ?? "", tabId);

      const setStreaming = Effect.fnUntraced(function* (tabId: PreviewTabId, wanted: boolean) {
        if (wanted === streaming.has(tabId)) return;
        if (wanted) streaming.add(tabId);
        else streaming.delete(tabId);
        yield* send(link, { type: "stream", tabId, enabled: wanted });
        // The next viewer starts from the tab as it is then, not from the last picture of it.
        if (!wanted) yield* mediaHub.endStream(streamOf(tabId));
      });

      const watchTabs = Effect.fnUntraced(function* (tabs: ConnectedHost["tabs"]) {
        // A tab no thread has taken is the user's own still, and is not shown to anyone.
        const open = new Set(tabs.flatMap((tab) => (tab.threadId === null ? [] : [tab.tabId])));
        for (const [tabId, stop] of watched) {
          if (open.has(tabId)) continue;
          stop();
          watched.delete(tabId);
          if (streaming.delete(tabId)) yield* mediaHub.endStream(streamOf(tabId));
        }
        for (const tabId of open) {
          if (watched.has(tabId)) continue;
          const streamId = streamOf(tabId);
          watched.set(
            tabId,
            yield* mediaHub.onSubscribers(
              streamId,
              (count) => void Queue.offerUnsafe(viewerChanges, { tabId, count }),
            ),
          );
          yield* setStreaming(tabId, (yield* mediaHub.subscriberCount(streamId)) > 0);
        }
      });

      const followViewers = Queue.take(viewerChanges).pipe(
        Effect.flatMap(({ tabId, count }) =>
          watched.has(tabId) ? setStreaming(tabId, count > 0) : Effect.void,
        ),
        Effect.forever,
      );

      yield* Effect.addFinalizer(() =>
        Effect.suspend(() => {
          for (const stop of watched.values()) stop();
          return Effect.forEach(streaming, (tabId) => mediaHub.endStream(streamOf(tabId)), {
            discard: true,
          });
        }),
      );

      yield* Effect.addFinalizer(() =>
        SubscriptionRef.update(hosts, (current) => {
          if (
            host === undefined ||
            current.get(host.clientId)?.connectionId !== host.connectionId
          ) {
            return current;
          }
          const next = new Map(current);
          next.delete(host.clientId);
          return next;
        }),
      );

      const reject = (reason: ExternalBrowserSocketRejected["reason"]) =>
        new ExternalBrowserSocketRejected({ reason });

      // Frames are frequent and share the socket's span.
      const sendNext = Effect.fnUntraced(function* () {
        const frame = encodeServerMessage(yield* Queue.take(link.outbound));
        if (writableLength() + Buffer.byteLength(frame) > MAX_SOCKET_BUFFER_BYTES) {
          return yield* reject("browser_too_slow");
        }
        yield* writer.write(frame);
      });

      const register = Effect.fn("ExternalBrowserGateway.register")(function* (
        hello: Extract<ExternalBrowserWsClientMessage, { readonly type: "hello" }>,
      ) {
        // The id a browser picks only tells that session's browsers apart. The id everything else
        // uses is derived with the session, so a browser cannot claim a built-in host's id, or
        // another session's browser and the threads bound to it.
        const clientId = `${yield* sessionHostPrefix(sessionId)}${(yield* digest.digestHex(
          Digest.sha256,
          new TextEncoder().encode(`${sessionId}\n${hello.clientId}`),
        )).slice(0, 16)}`;
        // Agents find a browser by its name. The app's own name beats the extension's guess, which
        // cannot tell Chrome from a fork that presents itself as Chrome; a name the user chose beats both.
        const appName = localAppName === undefined ? undefined : yield* localAppName;
        const name = hello.named === true ? undefined : appName;
        const external = {
          sessionId,
          label: name === undefined ? hello.label : `${name} on ${hello.os}`,
          browserName: name ?? hello.browserName,
          os: hello.os,
          loopbackShared: hello.loopbackShared === true,
          instanceId: hello.clientId,
          productName:
            appName ?? hello.productName ?? (hello.named === true ? undefined : hello.browserName),
        };
        // One step, so a browser that reconnects replaces exactly the socket it had.
        const previous = yield* SubscriptionRef.modifyEffect(
          hosts,
          Effect.fnUntraced(function* (current) {
            const connected = yield* Deferred.make<string>();
            const requests = yield* broker.connect(
              {
                clientId,
                environmentId,
                supportedOperations: hello.supportedOperations.filter(isKnownOperation),
              },
              { external },
            );
            yield* Stream.runForEach(requests, (event) =>
              event.type === "connected"
                ? Deferred.succeed(connected, event.connectionId)
                : send(link, { type: "request", request: event.request }),
            ).pipe(Effect.ensuring(Deferred.succeed(brokerGone, undefined)), Effect.forkIn(scope));
            const entry: ConnectedHost = {
              ...link,
              ...external,
              clientId,
              connectionId: yield* Deferred.await(connected),
              sessionId,
              connectedAt: DateTime.formatIso(yield* DateTime.now),
              tabs: [],
              pendingApprovals: [],
            };
            // Set before the entry is published, so the finalizer always knows what to remove.
            host = entry;
            return [current.get(clientId), new Map(current).set(clientId, entry)] as const;
          }),
        );
        previous?.close();
        const extensionVersion = yield* installer.installedVersion;
        yield* send(link, {
          type: "welcome",
          protocolVersion: Math.min(hello.protocolVersion, EXTERNAL_BROWSER_PROTOCOL_VERSION),
          environmentId,
          sessionId,
          ...(extensionVersion === undefined ? {} : { extensionVersion }),
        });
      });

      // Frames are frequent and share the socket's span.
      const receive = Effect.fnUntraced(function* (chunk: Uint8Array | string) {
        const byteLength = typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
        if (byteLength > MAX_INBOUND_FRAME_BYTES) return yield* reject("frame_too_large");
        lastSeenMs = yield* Clock.currentTimeMillis;
        const picture = typeof chunk === "string" ? undefined : decodeExternalBrowserFrame(chunk);
        if (picture !== undefined) {
          // Only a tab that is being watched has pictures to pass on; any other is dropped here.
          const tabId = PreviewTabId.make(picture.tabId);
          if (!streaming.has(tabId)) return;
          yield* send(link, { type: "frameAck", tabId });
          if (
            picture.jpeg.byteLength > MAX_PICTURE_BYTES ||
            picture.width === 0 ||
            picture.height === 0
          ) {
            return;
          }
          const streamId = streamOf(tabId);
          yield* mediaHub.publishImageFrame(
            streamId,
            {
              version: 1,
              surface: "browser",
              streamId,
              codec: "jpeg",
              width: picture.width,
              height: picture.height,
            },
            picture.jpeg,
          );
          return yield* mediaHub.publishStatus(streamId, { state: "live" });
        }
        const frame = typeof chunk === "string" ? chunk : textDecoder.decode(chunk);
        const message = Option.getOrUndefined(decodeClientMessage(frame));
        if (message === undefined) {
          return yield* Effect.logWarning("external browser sent a frame that is not a message", {
            byteLength,
          });
        }
        if (message.type === "ping") return yield* send(link, { type: "pong" });
        if (message.type === "pong") return;
        if (message.type === "hello") {
          if (host !== undefined) return;
          if (message.protocolVersion < EXTERNAL_BROWSER_MIN_PROTOCOL_VERSION) {
            return yield* reject("unsupported_protocol_version");
          }
          return yield* register(message);
        }
        const current = host;
        if (current === undefined) return;
        if (message.type === "response") {
          const result = withResponseUrl(message.result, message.url);
          return yield* broker
            .respond({
              clientId: current.clientId,
              connectionId: current.connectionId,
              requestId: message.requestId,
              ok: message.ok,
              ...(result === undefined ? {} : { result }),
              ...(message.error === undefined ? {} : { error: message.error }),
            })
            .pipe(Effect.ignore);
        }
        if (message.type === "streamStatus") {
          if (!streaming.has(message.tabId)) return;
          return yield* mediaHub.publishStatus(streamOf(message.tabId), {
            state: message.state,
            ...(message.detail === undefined ? {} : { detail: message.detail }),
          });
        }
        // Browsers resend their state freely; only a change is worth a snapshot to every client.
        if (frame === lastState) return;
        // Clients keep the last state that fit; the log says why theirs stopped moving.
        if (byteLength > MAX_STATE_FRAME_BYTES) {
          if (stateTooLarge) return;
          stateTooLarge = true;
          return yield* Effect.logWarning("external browser state is too large to pass on", {
            clientId: current.clientId,
            byteLength,
            maximumBytes: MAX_STATE_FRAME_BYTES,
          });
        }
        stateTooLarge = false;
        lastState = frame;
        const next: ConnectedHost = {
          ...current,
          tabs: message.tabs,
          pendingApprovals: message.pendingApprovals.map((approval) => ({
            ...approval,
            clientId: current.clientId,
          })),
        };
        host = next;
        yield* SubscriptionRef.update(hosts, (connected) =>
          connected.get(next.clientId)?.connectionId === next.connectionId
            ? new Map(connected).set(next.clientId, next)
            : connected,
        );
        yield* broker.setTabs(next, next.tabs);
        yield* watchTabs(next.tabs);
      });

      const receiveLoop = reader.pull.pipe(
        Effect.flatMap((chunks) => Effect.forEach(chunks, receive, { discard: true })),
        Effect.forever,
      );

      const helloDeadline = Effect.sleep(HELLO_TIMEOUT).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            host === undefined ? Effect.fail(reject("hello_timeout")) : Effect.never,
          ),
        ),
      );

      const heartbeat = Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          now - lastSeenMs > HEARTBEAT_STALE_MS
            ? Effect.fail(reject("heartbeat_timeout"))
            : send(link, { type: "ping" }),
        ),
        Effect.repeat(Schedule.spaced(HEARTBEAT_INTERVAL)),
      );

      const closeWith = (code: number, reason: string) =>
        writer
          .write(new Socket.CloseEvent(code, reason))
          .pipe(Effect.ignore, Effect.andThen(Effect.sleep(CLOSE_GRACE)));

      const turnedOff = enabledChanges.pipe(
        Stream.filter((on) => !on),
        Stream.runHead,
        // Only the switch ends the socket here, not the end of the changes.
        Effect.flatMap((off) => (Option.isSome(off) ? Effect.void : Effect.never)),
      );

      yield* Effect.raceAllFirst([
        turnedOff.pipe(Effect.andThen(closeWith(TURNED_OFF_CLOSE_CODE, "turned off in Labs"))),
        Effect.forever(sendNext()),
        receiveLoop,
        helloDeadline,
        heartbeat,
        followViewers,
        Deferred.await(brokerGone),
      ]).pipe(
        Effect.catchTags({
          ExternalBrowserSocketRejected: ({ reason }) =>
            Effect.logWarning("external browser socket closed", { reason }).pipe(
              // Told why, an outdated extension asks the user to update it instead of redialing.
              Effect.andThen(
                reason === "unsupported_protocol_version"
                  ? closeWith(EXTERNAL_BROWSER_OUTDATED_CLOSE_CODE, "extension outdated")
                  : Effect.void,
              ),
            ),
        }),
        Effect.ignore,
        Effect.ensuring(Effect.sync(destroyTransport)),
      );
    },
    (served) => served.pipe(Effect.scoped, Effect.ignore),
  );

  const snapshot = Effect.all([
    enabled,
    SubscriptionRef.get(hosts),
    broker.listPairedHosts,
    broker.listThreadBindings,
  ]).pipe(
    Effect.map(([on, connected, paired, threadBindings]) =>
      on ? toSnapshot(connected, paired, threadBindings) : EMPTY_SNAPSHOT,
    ),
  );

  return ExternalBrowserGateway.of({
    snapshot,
    events: Stream.zipLatestWith(
      Stream.zipLatestWith(
        SubscriptionRef.changes(hosts),
        broker.pairedHostChanges,
        (connected, paired) => [connected, paired] as const,
      ),
      broker.threadBindingChanges,
      ([connected, paired], threadBindings) => ({
        type: "snapshot" as const,
        snapshot: toSnapshot(connected, paired, threadBindings),
      }),
    ).pipe(
      Stream.zipLatestWith(enabledChanges, (event, on) =>
        on ? event : { ...event, snapshot: EMPTY_SNAPSHOT },
      ),
      Stream.buffer({ capacity: 1, strategy: "sliding" }),
      Stream.throttle({ cost: () => 1, units: 1, duration: SNAPSHOT_INTERVAL }),
    ),
    bindThread,
    clearThread,
    forgetEndedSessions,
    resolveOriginApproval,
    serveSocket,
  });
});

export const layer = Layer.effect(ExternalBrowserGateway, make);

/**
 * The browser's port on this machine, for a browser that dialed a loopback address directly or
 * through the dev proxy. Anything forwarded from elsewhere (Tailscale Serve, a tunnel) has none.
 */
const loopbackPeerPort = (
  request: HttpServerRequest.HttpServerRequest,
  transport: {
    readonly remoteAddress?: string | undefined;
    readonly remotePort?: number | undefined;
  },
): Option.Option<number> => {
  const dialedLoopback = Option.exists(requestUrl(request), (url) =>
    isLocalLoopbackHost(url.hostname),
  );
  if (
    !dialedLoopback ||
    transport.remoteAddress === undefined ||
    !isLocalLoopbackHost(transport.remoteAddress.replace(/^::ffff:/i, "")) ||
    request.headers["x-forwarded-for"] !== undefined ||
    request.headers.forwarded !== undefined
  ) {
    return Option.none();
  }
  const proxied = Number(request.headers[DEV_PROXY_PEER_PORT_HEADER]);
  const port = Number.isInteger(proxied) && proxied > 0 ? proxied : transport.remotePort;
  return port === undefined ? Option.none() : Option.some(port);
};

export const routeLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const gateway = yield* ExternalBrowserGateway;
    const localBrowserApp = yield* LocalBrowserApp.LocalBrowserApp;
    yield* router.add(
      "GET",
      EXTERNAL_BROWSER_WS_ROUTE,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (
          Option.match(requestUrl(request), {
            onNone: () => true,
            onSome: (url) => url.pathname !== EXTERNAL_BROWSER_WS_ROUTE,
          }) ||
          request.headers.upgrade?.toLowerCase() !== "websocket"
        ) {
          return HttpServerResponse.text("Not Found", { status: 404 });
        }
        const session = yield* authenticateMediaRequest(AuthBrowserHostServeScope, "browser-host");
        // A browser host proves its key on every connect: a ticket for this socket carries the
        // session's key, and a session without one (a cookie or bearer token) cannot serve.
        if (session.proofKeyThumbprint === undefined) {
          return yield* failEnvironmentAuthInvalid("invalid_credential", "invalid_proof");
        }
        const switched = yield* Effect.result(requireExternalBrowsers);
        if (Result.isFailure(switched)) {
          return HttpServerResponse.text(switched.failure.message, { status: 403 });
        }
        const sessions = yield* SessionStore.SessionStore;
        const incoming = NodeHttpServerRequest.toIncomingMessage(request);
        // Without deflate every pending write sits in the socket buffer serveSocket bounds.
        delete incoming.headers["sec-websocket-extensions"];
        const transport = incoming.socket;
        const localAppName = loopbackPeerPort(request, transport).pipe(
          Option.map(localBrowserApp.owningLoopbackPeer),
          Option.getOrUndefined,
        );
        const socket = yield* request.upgrade;
        // A session that can no longer be read closes the socket as a revoked one does.
        const revoked = sessions.awaitInvalidation(session.sessionId).pipe(
          Effect.andThen(socket.writer),
          Effect.flatMap((writer) => writer.write(new Socket.CloseEvent(4401, "session revoked"))),
          Effect.ignore,
          Effect.andThen(Effect.sleep(CLOSE_GRACE)),
          Effect.scoped,
        );
        // Counted as one of the session's sockets, as the main one is: a session that expires
        // while its browser is connected stays listed, and is reported gone when this closes.
        yield* Effect.acquireUseRelease(
          sessions.markConnected(session.sessionId),
          () =>
            Effect.raceFirst(
              gateway.serveSocket({
                sessionId: session.sessionId,
                socket,
                destroyTransport: () => transport.destroy(),
                writableLength: () => transport.writableLength,
                ...(localAppName === undefined ? {} : { localAppName }),
              }),
              revoked,
            ).pipe(Effect.ensuring(Effect.sync(() => transport.destroy()))),
          () => sessions.markDisconnected(session.sessionId),
        );
        return HttpServerResponse.empty();
      }),
    );
  }),
);

/** A thread that is deleted or archived gives up its browser, and an ended session its threads. */
export const layerCleanup = Layer.effectDiscard(
  Effect.gen(function* () {
    const gateway = yield* ExternalBrowserGateway;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sessions = yield* SessionStore.SessionStore;
    const forgetEndedSessions = gateway.forgetEndedSessions(
      sessions
        .listActive()
        .pipe(Effect.map((active) => active.map((session) => session.sessionId))),
    );
    // No event marks a session that runs out while its browser is away, so they are also
    // checked now and then.
    yield* forkParked(
      Stream.runForEach(sessions.streamChanges, (change) =>
        change.type === "clientRemoved" ? forgetEndedSessions : Effect.void,
      ).pipe(
        Effect.zip(Effect.repeat(forgetEndedSessions, Schedule.spaced("1 hour")), {
          concurrent: true,
        }),
      ),
    );
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "thread.deleted" || event.type === "thread.archived"
          ? gateway.clearThread(event.threadId)
          : Effect.void,
      ),
    );
  }),
);
