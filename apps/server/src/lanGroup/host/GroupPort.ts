// @effect-diagnostics nodeBuiltinImport:off - The group port is a node:https server with its own certificate.
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  LAN_GROUP_BROWSER_APP_PATH,
  LAN_GROUP_BROWSER_JOIN_PATH,
  LAN_GROUP_DEFAULT_PORT,
  LAN_GROUP_HOST_PREFIX,
  LanGroupCommandEnvelope,
  LanGroupError,
  type LanGroupEvent,
  LanGroupEventEnvelope,
  LanGroupId,
  LanGroupJoinRequest,
  type LanGroupJoinResult,
  LanGroupMemberId,
  formatLanGroupInviteUrl,
  lanGroupSessionCookieName,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ByteSize from "effect/ByteSize";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as Socket from "effect/socket/Socket";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";

import { base64UrlDecodeUtf8, base64UrlEncode } from "../../auth/utils.ts";
import * as PayloadSigner from "../../auth/PayloadSigner.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerHttp from "../../http.ts";
import { requestUrl } from "../../requestUrl.ts";
import { LanGroupJobs } from "../ports/LanGroupAi.ts";
import { type LanGroupDispatcher, makeDispatcher } from "./dispatch.ts";
import { type HubEvent, LanGroupHostStore, type MemberState } from "./HostStore.ts";
import { isLanAddress, lanAddresses } from "./network.ts";
import {
  certificateFingerprint,
  certificateIpAddresses,
  generatePrivateKeyPem,
  signCertificate,
} from "./tls.ts";

/** Overrides for the group port; the port otherwise comes from T3CODE_LAN_GROUP_PORT or 3774. */
export const LanGroupPortOptions = Context.Reference<{
  readonly port?: number;
  /** The address invite links name, instead of this machine's first LAN address. */
  readonly advertiseHost?: string;
}>("t3/lanGroup/host/GroupPort/LanGroupPortOptions", { defaultValue: () => ({}) });

const KEY_SECRET = "lan-group-tls-key";
const CERT_SECRET = "lan-group-tls-cert";
const SIGNING_SECRET = "lan-group-member-signing-key";
const COOKIE_PREFIX = lanGroupSessionCookieName("");
const COOKIE_MAX_AGE = Duration.days(365);
const JOIN_MAX_BODY_BYTES = 64 * 1024;
// Base64 of the largest attachment, plus the envelope.
const COMMAND_MAX_BODY_BYTES = 6 * 1024 * 1024;
const ADDRESS_CHECK_INTERVAL = Duration.minutes(1);
const TCP_KEEPALIVE_MS = 15_000;
const REMOVED_CLOSE_CODE = 4001;
const NO_STORE = { "cache-control": "no-store" };
// Attachments never run as a page on the group's origin.
const FILE_HEADERS = {
  ...NO_STORE,
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
};
const INLINE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

const Claims = Schema.Struct({
  k: Schema.Literal("lan-group-member"),
  g: LanGroupId,
  m: LanGroupMemberId,
  v: Schema.Number,
});
const ClaimsJson = Schema.fromJsonString(Claims);
const encodeClaims = Schema.encodeEffect(ClaimsJson);
const decodeClaims = Schema.decodeUnknownEffect(ClaimsJson);
const decodeJoinRequest = Schema.decodeUnknownEffect(LanGroupJoinRequest);
const decodeCommandEnvelope = Schema.decodeUnknownEffect(LanGroupCommandEnvelope);
const encodeEnvelope = Schema.encodeEffect(Schema.fromJsonString(LanGroupEventEnvelope));

const unauthorized = new LanGroupError({
  message: "This group does not know this member any more.",
  code: "unauthorized",
});
const forbidden = (message: string) => new LanGroupError({ message, code: "forbidden" });
const invalid = (message: string) => new LanGroupError({ message, code: "invalid" });
const unavailable = (message: string) => new LanGroupError({ message, code: "unavailable" });

const errorStatus = (code: string | undefined) => {
  switch (code) {
    case "unauthorized":
      return 401;
    case "forbidden":
      return 403;
    case "not-found":
      return 404;
    case "conflict":
      return 409;
    case "unavailable":
    case "unreachable":
      return 503;
    default:
      return 400;
  }
};

const json = (body: unknown, status = 200) =>
  HttpServerResponse.text(JSON.stringify(body), {
    status,
    contentType: "application/json",
    headers: NO_STORE,
  });

const errorResponse = (error: LanGroupError) =>
  Effect.succeed(
    json({ code: error.code ?? "invalid", message: error.message }, errorStatus(error.code)),
  );

const isStaticFile = (pathname: string) => /^\/(?:[\w.-]+\/)*[\w-][\w.-]*\.[\w]+$/.test(pathname);

/** Only the group protocol, the browser pages and the web bundle's files answer on this port. */
const layerOnlyGroupPaths = HttpRouter.middleware(
  (httpEffect) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
      const pathname = request.url.split("?", 1)[0] ?? "";
      if (pathname === "/") {
        return Effect.succeed(
          HttpServerResponse.redirect(LAN_GROUP_BROWSER_APP_PATH, { status: 302 }),
        );
      }
      const allowed =
        pathname.startsWith(`${LAN_GROUP_HOST_PREFIX}/`) ||
        pathname === LAN_GROUP_BROWSER_JOIN_PATH ||
        pathname === LAN_GROUP_BROWSER_APP_PATH ||
        ((request.method === "GET" || request.method === "HEAD") &&
          !pathname.startsWith("/api/") &&
          !pathname.startsWith("/.well-known/") &&
          isStaticFile(pathname));
      return allowed
        ? httpEffect
        : Effect.succeed(json({ code: "not-found", message: "Not found." }, 404));
    }),
  { global: true },
);

interface Running {
  readonly server: NodeHttps.Server;
  readonly port: number;
  readonly host: string;
  readonly keyPem: string;
  readonly certPem: string;
  readonly fingerprint: string;
}

export class LanGroupPort extends Context.Service<
  LanGroupPort,
  {
    /** Opens the port, creating the certificate on first use. */
    readonly ensureRunning: () => Effect.Effect<void, LanGroupError>;
    /** The group's invite link; null while the port is closed. */
    readonly inviteUrl: (groupId: LanGroupId) => Effect.Effect<string | null, LanGroupError>;
    readonly dispatcher: LanGroupDispatcher;
    /** Closes the member's event connections, as a dropped network would. */
    readonly disconnect: (groupId: LanGroupId, memberId: LanGroupMemberId) => Effect.Effect<void>;
  }
>()("t3/lanGroup/host/GroupPort/LanGroupPort") {}

const make = Effect.gen(function* () {
  const store = yield* LanGroupHostStore;
  const jobs = yield* LanGroupJobs;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const signer = yield* PayloadSigner.make(SIGNING_SECRET);
  const options = yield* LanGroupPortOptions;
  const platform = yield* HostProcess.Platform;
  const hostname = yield* HostProcess.Hostname;
  const scope = yield* Effect.scope;
  // The web bundle route reads the server's static directory.
  const staticContext = yield* Effect.context<
    ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path
  >();
  const startLock = yield* Semaphore.make(1);
  let running: Running | null = null;
  const kicks = new Map<string, Set<Deferred.Deferred<void>>>();

  const inviteUrl = Effect.fn("LanGroupPort.inviteUrl")(function* (groupId: LanGroupId) {
    const current = running;
    if (current === null) return null;
    return formatLanGroupInviteUrl({
      hostUrl: `https://${current.host}:${current.port}`,
      code: yield* store.inviteCode(groupId),
      certFingerprint: current.fingerprint,
    });
  });
  const dispatcher = yield* makeDispatcher(inviteUrl);

  const issueCredential = Effect.fn("LanGroupPort.issueCredential")(function* (
    member: MemberState,
  ) {
    const payload = base64UrlEncode(
      yield* encodeClaims({
        k: "lan-group-member",
        g: member.groupId,
        m: member.memberId,
        v: member.credentialVersion,
      }),
    );
    return `${payload}.${yield* signer.sign(payload)}`;
  }, Effect.orDie);

  // Checked on every request against the member as it is now, so removal takes effect at once.
  const verifyCredential = Effect.fn("LanGroupPort.verifyCredential")(function* (token: string) {
    const [payload, signature, extra] = token.split(".");
    if (!payload || !signature || extra !== undefined) return null;
    if (!(yield* signer.verify(payload, signature).pipe(Effect.orDie))) return null;
    const claims = yield* decodeClaims(base64UrlDecodeUtf8(payload)).pipe(Effect.option);
    if (Option.isNone(claims)) return null;
    const member = yield* store.member(claims.value.g, claims.value.m);
    return member === null || member.removed || member.credentialVersion !== claims.value.v
      ? null
      : member;
  });

  const ownOrigin = (request: HttpServerRequest.HttpServerRequest) =>
    `https://${request.headers.host ?? ""}`;

  /** Desktop members send a bearer credential; browsers a cookie, with a matching Origin to write. */
  const authenticate = Effect.fn("LanGroupPort.authenticate")(function* (
    request: HttpServerRequest.HttpServerRequest,
    url: URL,
    mode: "read" | "write",
  ) {
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== ownOrigin(request)) {
      return yield* forbidden("This request came from another site.");
    }
    const bearer = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
    if (bearer !== undefined) return (yield* verifyCredential(bearer)) ?? (yield* unauthorized);
    const groupParam = url.searchParams.get("group");
    const names =
      groupParam === null
        ? Object.keys(request.cookies).filter((name) => name.startsWith(COOKIE_PREFIX))
        : [lanGroupSessionCookieName(groupParam)];
    const members: Array<MemberState> = [];
    for (const name of names) {
      const member = yield* verifyCredential(request.cookies[name] ?? "");
      if (member !== null) members.push(member);
    }
    const member = members.length === 1 ? members[0] : undefined;
    if (member === undefined) return yield* unauthorized;
    if (mode === "write" && origin === undefined) {
      return yield* forbidden("A browser request must say where it came from.");
    }
    return member;
  });

  const readJson = Effect.fn("LanGroupPort.readJson")(function* (
    request: HttpServerRequest.HttpServerRequest,
    maxBytes: number,
  ) {
    if (Number(request.headers["content-length"] ?? "0") > maxBytes) {
      return yield* invalid("The request is too large.");
    }
    return yield* request.json.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(maxBytes)),
      Effect.mapError(() => invalid("The request was not valid JSON.")),
    );
  });

  const requestAndUrl = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) return yield* invalid("Bad request.");
    return { request, url: url.value };
  });

  const withRequest = Effect.fn("LanGroupPort.request")(
    function* (
      handler: (
        request: HttpServerRequest.HttpServerRequest,
        url: URL,
      ) => Effect.Effect<HttpServerResponse.HttpServerResponse, LanGroupError>,
    ) {
      const { request, url } = yield* requestAndUrl;
      return yield* handler(request, url);
    },
    Effect.catchTags({ LanGroupError: errorResponse }),
  );

  const joinRoute = HttpRouter.add(
    "POST",
    `${LAN_GROUP_HOST_PREFIX}/join`,
    withRequest((request) =>
      Effect.gen(function* () {
        const origin = request.headers.origin;
        if (origin !== undefined && origin !== ownOrigin(request)) {
          return yield* forbidden("This request came from another site.");
        }
        const body = yield* readJson(request, JOIN_MAX_BODY_BYTES).pipe(
          Effect.flatMap((value) =>
            decodeJoinRequest(value).pipe(Effect.mapError(() => invalid("Bad join request."))),
          ),
        );
        const member = yield* store.joinByInvite(body.inviteCode, {
          name: body.name,
          client: body.client,
          offersAi: body.offersAi,
        });
        if (member === null) {
          return yield* forbidden("This invite link has expired or was replaced.");
        }
        const { groupId } = member;
        const credential = yield* issueCredential(member);
        const result: LanGroupJoinResult = {
          groupId,
          memberId: member.memberId,
          credential: body.client === "desktop" ? credential : "",
          snapshot: yield* dispatcher.snapshot(member),
        };
        if (body.client === "desktop") return json(result);
        return yield* json(result).pipe(
          HttpServerResponse.setCookie(lanGroupSessionCookieName(groupId), credential, {
            httpOnly: true,
            secure: true,
            sameSite: "strict",
            path: LAN_GROUP_HOST_PREFIX,
            maxAge: COOKIE_MAX_AGE,
          }),
          Effect.orDie,
        );
      }),
    ),
  );

  const snapshotRoute = HttpRouter.add(
    "GET",
    `${LAN_GROUP_HOST_PREFIX}/snapshot`,
    withRequest((request, url) =>
      authenticate(request, url, "read").pipe(
        Effect.flatMap(dispatcher.snapshot),
        Effect.map((snapshot) => json(snapshot)),
      ),
    ),
  );

  const commandRoute = HttpRouter.add(
    "POST",
    `${LAN_GROUP_HOST_PREFIX}/command`,
    withRequest((request, url) =>
      Effect.gen(function* () {
        // The member is checked before the body is read, so only members make the host parse 6 MB.
        const member = yield* authenticate(request, url, "write");
        const envelope = yield* readJson(request, COMMAND_MAX_BODY_BYTES).pipe(
          Effect.flatMap((value) =>
            decodeCommandEnvelope(value).pipe(Effect.mapError(() => invalid("Bad command."))),
          ),
        );
        return json(yield* dispatcher.dispatch(member, envelope.requestId, envelope.command));
      }),
    ),
  );

  const attachmentRoute = HttpRouter.add(
    "GET",
    `${LAN_GROUP_HOST_PREFIX}/attachments/*`,
    withRequest((request, url) =>
      Effect.gen(function* () {
        const member = yield* authenticate(request, url, "read");
        const attachmentId = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
        const attachment = yield* store.getAttachment(member.groupId, attachmentId);
        if (attachment === null) {
          return yield* new LanGroupError({ message: "No such attachment.", code: "not-found" });
        }
        const inline = INLINE_IMAGE_TYPES.has(attachment.mimeType);
        return HttpServerResponse.uint8Array(attachment.data, {
          contentType: inline ? attachment.mimeType : "application/octet-stream",
          headers: {
            ...FILE_HEADERS,
            "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(attachment.name)}`,
          },
        });
      }),
    ),
  );

  const serveEvents = Effect.fnUntraced(function* (
    request: HttpServerRequest.HttpServerRequest,
    member: MemberState,
    after: number,
  ) {
    const { groupId, memberId } = member;
    // Subscribed before reading the log, so nothing falls between the replay and live events.
    const subscription = yield* PubSub.subscribe(store.hub);
    // Removed since its credential checked out: closed as a removal it sees live would be.
    const current = yield* store.member(groupId, memberId);
    const removed =
      current === null || current.removed || current.credentialVersion !== member.credentialVersion;
    const replay = yield* store.eventsAfter(groupId, memberId, after);
    const socket = yield* request.upgrade;
    const writer = yield* socket.writer;
    const reader = yield* socket.reader;
    const send = (seq: number, event: LanGroupEvent) =>
      encodeEnvelope({ seq, event }).pipe(Effect.orDie, Effect.flatMap(writer.write));
    const closeRemoved = writer.write(new Socket.CloseEvent(REMOVED_CLOSE_CODE, "removed"));
    if (removed) {
      yield* closeRemoved;
      return HttpServerResponse.empty();
    }
    const kick = yield* Deferred.make<void>();
    const key = `${groupId}/${memberId}`;
    const kicksForMember = kicks.get(key) ?? new Set();
    kicks.set(key, kicksForMember.add(kick));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => kicksForMember.delete(kick)).pipe(
        Effect.andThen(store.connectionClosed(groupId, memberId)),
        Effect.ignore,
      ),
    );
    yield* store.connectionOpened(groupId, memberId);
    // Live events follow the host's own position, also for a client that was ahead of it.
    let delivered = replay.lastSeq;
    if (replay.events === null) {
      yield* send(replay.lastSeq, { type: "resync.required" });
    } else {
      for (const item of replay.events) {
        yield* send(item.seq, item.event);
        if (item.event.type === "you.removed") {
          yield* closeRemoved;
          return HttpServerResponse.empty();
        }
      }
    }
    // Job offers it missed while away (past the log) come again; the subscription above gets them.
    yield* jobs.resendPending(groupId, memberId).pipe(Effect.ignore);
    const forMe = (item: HubEvent) =>
      item.groupId === groupId &&
      (item.to === null || item.to === memberId) &&
      item.seq > delivered;
    const push = Effect.gen(function* () {
      while (true) {
        const item = yield* PubSub.take(subscription);
        if (!forMe(item)) continue;
        delivered = item.seq;
        yield* send(item.seq, item.event);
        if (item.event.type === "you.removed") return yield* closeRemoved;
      }
    });
    // The member sends nothing; reading notices when it goes away.
    const read = Effect.forever(reader.pull);
    yield* Effect.raceFirst(Effect.raceFirst(push, read), Deferred.await(kick)).pipe(Effect.ignore);
    yield* writer.write(new Socket.CloseEvent(1001, "closing")).pipe(Effect.ignore);
    return HttpServerResponse.empty();
  });

  // Not traced as one span: the request middleware traces the long-lived connection.
  const eventsRoute = HttpRouter.add(
    "GET",
    `${LAN_GROUP_HOST_PREFIX}/events`,
    Effect.gen(function* () {
      const { request, url } = yield* requestAndUrl;
      if (request.headers.upgrade?.toLowerCase() !== "websocket") {
        return yield* invalid("Events need a WebSocket.");
      }
      const member = yield* authenticate(request, url, "write");
      const after = Number(url.searchParams.get("after") ?? "0");
      if (!Number.isSafeInteger(after) || after < 0) return yield* invalid("Bad position.");
      // Once upgraded, a failure only ends the connection.
      return yield* Effect.scoped(serveEvents(request, member, after)).pipe(
        Effect.catchTags({
          SocketError: () => Effect.succeed(HttpServerResponse.empty()),
          HttpServerError: () => Effect.succeed(HttpServerResponse.empty()),
        }),
      );
    }).pipe(Effect.catchTags({ LanGroupError: errorResponse })),
  );

  // Other protocol paths must not fall through to the web bundle.
  const unknownProtocolRoute = HttpRouter.add(
    "*",
    `${LAN_GROUP_HOST_PREFIX}/*`,
    Effect.succeed(json({ code: "not-found", message: "Not found." }, 404)),
  );

  const layerRoutes = Layer.mergeAll(
    joinRoute,
    snapshotRoute,
    commandRoute,
    attachmentRoute,
    eventsRoute,
    unknownProtocolRoute,
    ServerHttp.layerStaticAndDevRoute,
  ).pipe(Layer.provide(layerOnlyGroupPaths));

  const readText = (name: string) =>
    secrets
      .get(name)
      .pipe(
        Effect.map(Option.map((bytes) => new TextDecoder().decode(bytes))),
        Effect.map(Option.getOrNull),
      );
  const writeText = (name: string, value: string) =>
    secrets.set(name, new TextEncoder().encode(value));

  /** The key once, and a certificate naming every current address, signed again when one is new. */
  const identity = Effect.fn("LanGroupPort.identity")(function* (addresses: ReadonlyArray<string>) {
    let keyPem = yield* readText(KEY_SECRET);
    if (keyPem === null) {
      keyPem = generatePrivateKeyPem();
      yield* writeText(KEY_SECRET, keyPem);
    }
    const stored = yield* readText(CERT_SECRET);
    const wanted = [...new Set(["127.0.0.1", ...addresses])];
    if (stored !== null) {
      const named = new Set(certificateIpAddresses(stored));
      if (wanted.every((address) => named.has(address))) {
        return { keyPem, certPem: stored, signed: false };
      }
    }
    const certPem = signCertificate({
      privateKeyPem: keyPem,
      ipAddresses: wanted,
      dnsNames: ["localhost", hostname],
      serial: yield* random.randomBytes(16),
      now: yield* DateTime.now,
    });
    yield* writeText(CERT_SECRET, certPem);
    return { keyPem, certPem, signed: true };
  });

  const advertised = (addresses: ReadonlyArray<string>) =>
    options.advertiseHost ?? addresses[0] ?? "127.0.0.1";

  // A new LAN address gets a certificate naming it, from the same key, so links keep their pin.
  const followAddresses = Effect.gen(function* () {
    const current = running;
    if (current === null) return;
    const addresses = lanAddresses(platform);
    const next = yield* identity(addresses);
    if (next.signed) current.server.setSecureContext({ key: next.keyPem, cert: next.certPem });
    running = { ...current, certPem: next.certPem, host: advertised(addresses) };
  });

  const start = Effect.gen(function* () {
    if (running !== null) return;
    const addresses = lanAddresses(platform);
    const { keyPem, certPem } = yield* identity(addresses);
    const server = NodeHttps.createServer({ key: keyPem, cert: certPem });
    // Before TLS: both ends must be on the LAN, so a VPN, tailnet or port forward reaches nothing.
    server.on("connection", (socket) => {
      if (
        !(socket instanceof NodeNet.Socket) ||
        !isLanAddress(socket.localAddress) ||
        !isLanAddress(socket.remoteAddress)
      ) {
        socket.destroy();
        return;
      }
      // A member whose machine went to sleep shows as offline once keepalive gives up.
      socket.setKeepAlive(true, TCP_KEEPALIVE_MS);
    });
    const port =
      options.port ??
      (yield* Config.Port("T3CODE_LAN_GROUP_PORT").pipe(
        Config.withDefault(LAN_GROUP_DEFAULT_PORT),
      ));
    yield* HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
      Layer.provide(
        NodeHttpServer.layer(() => server, {
          host: "0.0.0.0",
          port,
          gracefulShutdownTimeout: Duration.seconds(1),
        }),
      ),
      Layer.provide(Layer.succeedContext(staticContext)),
      Layer.buildWithScope(scope),
    );
    const address = server.address();
    running = {
      server,
      port: typeof address === "object" && address !== null ? address.port : port,
      host: advertised(addresses),
      keyPem,
      certPem,
      fingerprint: certificateFingerprint(certPem),
    };
    yield* Effect.forkIn(
      followAddresses.pipe(
        Effect.catchCause((cause) => Effect.logWarning("LAN group port could not re-sign", cause)),
        Effect.repeat(Schedule.spaced(ADDRESS_CHECK_INTERVAL)),
      ),
      scope,
    );
  });

  const ensureRunning = () =>
    startLock
      .withPermits(1)(start)
      .pipe(
        Effect.tapCause((cause) => Effect.logWarning("LAN group port could not open", cause)),
        Effect.mapError((error) =>
          unavailable(
            `The group port could not open${"message" in error && typeof error.message === "string" ? `: ${error.message}` : "."}`,
          ),
        ),
      );

  return LanGroupPort.of({
    ensureRunning,
    inviteUrl,
    dispatcher,
    disconnect: Effect.fn("LanGroupPort.disconnect")(function* (groupId, memberId) {
      for (const kick of kicks.get(`${groupId}/${memberId}`) ?? []) {
        yield* Deferred.succeed(kick, undefined);
      }
    }),
  });
});

export const layer = Layer.effect(LanGroupPort, make);
