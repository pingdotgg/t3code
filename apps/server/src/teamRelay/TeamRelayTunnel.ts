/**
 * Keeps this server's tunnel to the Team Relay open (docs/internals/23_mobile-account.md), so its
 * person's phone reaches it without an address or a port. The relay only carries the traffic; the
 * listener authenticates it like any other remote client's.
 */
import { WebSocket } from "@effect/platform-node/NodeWS";
import { TEAM_RELAY_TUNNEL_HOST_PATH } from "@t3tools/contracts/teamRelayTunnel";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { nostrAuthorization, signHttpRequest, TEAM_RELAY_KEY_SECRET } from "./nip98.ts";
import * as TeamRelay from "./TeamRelay.ts";
import { makeTunnelForwarder } from "./tunnelForwarder.ts";

const RETRY_FIRST = Duration.seconds(1);
const RETRY_MAX = Duration.minutes(1);
/** After an answer that asking again soon won't change, as below. */
const RETRY_REFUSED = Duration.minutes(10);
/** A tunnel that lasted this long starts the back-off over when it drops. */
const SETTLED_AFTER = Duration.minutes(1);
const OPEN_TIMEOUT = Duration.seconds(10);
/** A sleeping laptop or a lost network drops the socket without a word; an unanswered ping shows it. */
const PING_EVERY = Duration.seconds(30);

class TunnelOpenError extends Schema.TaggedError<TunnelOpenError>()("TunnelOpenError", {
  /** The relay's HTTP answer, when it gave one instead of the socket. */
  status: Schema.optionalKey(Schema.Int),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return "The Team Relay tunnel could not be opened.";
  }
}

/** The relay has no tunnels (404), or doesn't take this key. */
const REFUSED_STATUSES: ReadonlySet<number | undefined> = new Set([401, 403, 404]);
/**
 * This key lost access (4003), or another server with this environment id took over (4009). Two
 * such servers would otherwise replace each other without end.
 */
const REFUSED_CLOSE_CODES: ReadonlySet<number | null> = new Set([4003, 4009]);

/** The tunnel's address in the socket's scheme, and in the http form its signature names. */
const hostUrls = (relayUrl: string) => {
  const signed = new URL(TEAM_RELAY_TUNNEL_HOST_PATH, relayUrl);
  signed.protocol = signed.protocol === "ws:" || signed.protocol === "http:" ? "http:" : "https:";
  const socket = new URL(signed);
  socket.protocol = signed.protocol === "http:" ? "ws:" : "wss:";
  return { signed: signed.href, socket: socket.href };
};

const openSocket = Effect.fnUntraced(function* (url: string, headers: Record<string, string>) {
  const socket = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const opening = new WebSocket(url, {
        headers,
        handshakeTimeout: Duration.toMillis(OPEN_TIMEOUT),
        perMessageDeflate: false,
      });
      // `ws` throws errors nobody listens for, such as one from closing it while it connects.
      opening.on("error", () => undefined);
      return opening;
    }),
    (opened) => Effect.sync(() => opened.terminate()),
  );
  yield* Effect.callback<void, TunnelOpenError>((resume) => {
    socket.once("error", (cause) => resume(Effect.fail(new TunnelOpenError({ cause }))));
    socket.once("unexpected-response", (request, response) => {
      const { statusCode: status } = response;
      resume(Effect.fail(new TunnelOpenError(status === undefined ? {} : { status })));
      request.destroy();
    });
    socket.once("open", () => {
      // The relay may send its first frames before this fiber listens for them.
      socket.pause();
      resume(Effect.void);
    });
  });
  return socket;
});

/** Forwards streams until the socket closes, and gives its close code if the relay sent one. */
const serve = Effect.fnUntraced(function* (
  socket: WebSocket,
  listener: { readonly host: string; readonly port: number },
) {
  const forwarder = yield* Effect.acquireRelease(
    Effect.sync(() =>
      makeTunnelForwarder({
        ...listener,
        send: (frame) => {
          if (socket.readyState === WebSocket.OPEN) socket.send(frame);
        },
      }),
    ),
    (opened) => Effect.sync(() => opened.close()),
  );
  let answered = true;
  socket.on("pong", () => {
    answered = true;
  });
  const closed = Effect.callback<number | null>((resume) => {
    socket.once("close", (code) => resume(Effect.succeed(code)));
    socket.on("message", (data, isBinary) => {
      if (isBinary && Buffer.isBuffer(data)) forwarder.receive(data);
    });
    if (socket.readyState === WebSocket.CLOSED) resume(Effect.succeed(null));
    else socket.resume();
  });
  const unanswered = Effect.gen(function* () {
    while (answered) {
      answered = false;
      socket.ping();
      yield* Effect.sleep(PING_EVERY);
    }
    return null;
  });
  return yield* Effect.race(closed, unanswered);
});

const make = Effect.gen(function* () {
  const teamRelay = yield* TeamRelay.TeamRelay;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const settings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const server = yield* HttpServer.HttpServer;

  const address = server.address;
  if (!NetAddress.isInetAddress(address) || !ManagedLimits.allowsConnect(policy)) return;
  const listener = {
    host: NetAddress.isUnspecified(address.address)
      ? "127.0.0.1"
      : NetAddress.formatIp(address.address),
    port: address.port,
  };

  /** One tunnel, from opening to its end. */
  const runOnce = Effect.fnUntraced(function* () {
    const { url, secretKey } = yield* teamRelay.credentials;
    const { environmentId, label } = yield* environment.getDescriptor;
    const urls = hostUrls(url);
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const socket = yield* openSocket(urls.socket, {
      authorization: nostrAuthorization(
        signHttpRequest(secretKey, { u: urls.signed, method: "GET", body: undefined }, now),
      ),
      "x-hub-environment": environmentId,
      "x-hub-label": encodeURIComponent(label),
    });
    yield* Effect.logDebug("Team Relay tunnel open");
    return yield* serve(socket, listener);
  }, Effect.scoped);

  const keepOpen = Effect.gen(function* () {
    let retry = RETRY_FIRST;
    while (true) {
      const startedAt = yield* Clock.currentTimeMillis;
      const outcome = yield* Effect.result(runOnce());
      const lasted = (yield* Clock.currentTimeMillis) - startedAt;
      const refused =
        outcome._tag === "Success"
          ? REFUSED_CLOSE_CODES.has(outcome.success)
          : outcome.failure._tag === "TunnelOpenError" &&
            REFUSED_STATUSES.has(outcome.failure.status);
      if (refused) {
        yield* Effect.logDebug("Team Relay won't keep a tunnel for this server", { outcome });
        retry = RETRY_FIRST;
        yield* Effect.sleep(RETRY_REFUSED);
        continue;
      }
      if (outcome._tag === "Failure")
        yield* Effect.logDebug("Team Relay tunnel failed", { cause: outcome.failure });
      if (lasted >= Duration.toMillis(SETTLED_AFTER)) retry = RETRY_FIRST;
      // Spread out, so a relay restart isn't met by every server at once.
      const jitter = yield* Random.nextBetween(0.5, 1);
      yield* Effect.sleep(Duration.times(retry, jitter));
      retry = Duration.min(Duration.times(retry, 2), RETRY_MAX);
    }
  });

  /** Changes whenever the tunnel should be closed, opened, or reopened as someone else. */
  let account = 0;
  const wanted = Stream.mergeAll(
    [
      Stream.succeed("account" as const),
      teamRelay.accountChanges.pipe(Stream.map(() => "account" as const)),
      settings.streamChanges.pipe(Stream.map(() => "settings" as const)),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Stream.mapEffect((change) =>
      Effect.gen(function* () {
        if (change === "account") account += 1;
        const current = yield* settings.getSettings;
        const signedOut = Option.isNone(yield* secrets.get(TEAM_RELAY_KEY_SECRET));
        const url = current.teamRelayUrl.trim();
        return {
          on: current.teamRelayRemoteAccess && url !== "" && !signedOut,
          url,
          account,
        };
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Team Relay tunnel is off: its settings could not be read", {
            cause,
          }).pipe(Effect.as({ on: false, url: "", account })),
        ),
      ),
    ),
    Stream.changesWith((a, b) => a.on === b.on && a.url === b.url && a.account === b.account),
  );
  yield* wanted.pipe(
    Stream.switchMap(({ on }) => (on ? Stream.fromEffect(keepOpen) : Stream.empty)),
    Stream.runDrain,
    forkParked,
  );
});

export const layer = Layer.effectDiscard(make);
