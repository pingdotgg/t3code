// Renders another environment's localhost pages in a local webview: the partition's loopback
// traffic goes to a SOCKS5 listener here, and each connection rides one WebSocket to the
// environment's /api/preview/tunnel. The page keeps its localhost origin. Forwarded ports take
// the same route from a plain listener, for any client on this machine.
import * as NodeDns from "node:dns";
import type * as NodeNet from "node:net";

import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import * as NodeWS from "@effect/platform-node/NodeWS";
import type {
  DesktopPortForward,
  DesktopPreviewTunnelAccessRequest,
  EnvironmentId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import type { NonEmptyReadonlyArray } from "effect/Array";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Socket from "effect/socket/Socket";

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { PREVIEW_TUNNEL_ACCESS_REQUEST_CHANNEL } from "../ipc/channels.ts";
import * as BrowserSession from "./BrowserSession.ts";

const ACCESS_TIMEOUT = "15 seconds";
const PROBE_TIMEOUT = "3 seconds";
const MAX_FORWARD_CONNECTIONS = 64;
const CONNECT_TIMEOUT = "10 seconds";
const OWNER_LOOKUP_TIMEOUT = "5 seconds";
const EPHEMERAL_BIND_ATTEMPTS = 8;
const MAX_PROXY_HEADER_BYTES = 16 * 1024;
const MAX_REQUEST_HEAD_BYTES = 256 * 1024;
const REQUEST_HEAD_TIMEOUT = "10 seconds";
const TLS_HANDSHAKE_RECORD = 0x16;

const REPLY_SUCCEEDED = 0;
const REPLY_FAILURE = 1;
const REPLY_NOT_ALLOWED = 2;
const REPLY_COMMAND_NOT_SUPPORTED = 7;
const REPLY_ADDRESS_NOT_SUPPORTED = 8;

const socksReply = (code: number) => Uint8Array.of(5, code, 0, 1, 0, 0, 0, 0, 0, 0);

const isLoopbackIp = (ip: NetAddress.IpAddress): boolean =>
  NetAddress.isLoopback(NetAddress.toCanonical(ip));

const isUnspecifiedIp = (ip: NetAddress.IpAddress): boolean =>
  NetAddress.isUnspecified(NetAddress.toCanonical(ip));

const normalizeHostLiteral = (typed: string): string => {
  const trimmed = typed.replace(/\.$/, "");
  const bracketed = /^\[([^\]]+)\]$/.exec(trimmed);
  if (!bracketed) {
    // A resolver reads `127.1`, `0x7f.1`, and `2130706433` as 127.0.0.1, as the URL parser does.
    const hostname = URL.parse(`http://${trimmed}`)?.hostname ?? "";
    return Result.isSuccess(NetAddress.ipv4FromString(hostname)) ? hostname : trimmed;
  }
  return Result.match(NetAddress.ipFromString(bracketed[1]!), {
    onSuccess: (ip) => (ip._tag === "Ipv6Address" ? NetAddress.formatIp(ip) : trimmed),
    onFailure: () => trimmed,
  });
};

// Chromium names the host as typed, so IP literals also arrive as domain names, and a fully
// qualified `localhost.` keeps its trailing dot.
const isLoopbackName = (typed: string): boolean => {
  const name = normalizeHostLiteral(typed.toLowerCase());
  return (
    name === "localhost" ||
    name.endsWith(".localhost") ||
    Result.match(NetAddress.ipFromString(name), {
      onSuccess: isLoopbackIp,
      onFailure: () => false,
    })
  );
};

const isUnspecifiedName = (typed: string): boolean =>
  Result.match(NetAddress.ipFromString(normalizeHostLiteral(typed.toLowerCase())), {
    onSuccess: isUnspecifiedIp,
    onFailure: () => false,
  });

// `*://` matches only http and https, so WebSocket schemes are listed separately.
const UNSPECIFIED_ADDRESS_URLS = ["http", "https", "ws", "wss"].flatMap((scheme) => [
  `${scheme}://0.0.0.0/*`,
  `${scheme}://[::]/*`,
]);

const sendUnspecifiedToLocalhost = (
  details: Electron.OnBeforeRequestListenerDetails,
  callback: (response: Electron.CallbackResponse) => void,
) => {
  const url = new URL(details.url);
  // A WebSocket handshake can't be redirected.
  if (url.protocol === "ws:" || url.protocol === "wss:") return callback({ cancel: true });
  url.hostname = "localhost";
  callback({ redirectURL: url.toString() });
};

type ExternalTarget = {
  readonly kind: "external";
  readonly host: string;
  readonly ip: NetAddress.IpAddress | null;
  readonly port: number;
};

type SocksRequest =
  | { readonly kind: "loopback"; readonly port: number }
  | ExternalTarget
  | { readonly refusal: number };

/** Undefined until the whole request has arrived. */
const parseConnect = (data: Buffer): SocksRequest | undefined => {
  if (data.length < 5) return undefined;
  const addressType = data[3];
  const hostLength =
    addressType === 1 ? 4 : addressType === 4 ? 16 : addressType === 3 ? 1 + data[4]! : -1;
  if (hostLength < 0 || (addressType === 3 && data[4] === 0)) {
    return { refusal: REPLY_ADDRESS_NOT_SUPPORTED };
  }
  if (data.length < 4 + hostLength + 2) return undefined;
  if (data[0] !== 5 || data[1] !== 1) return { refusal: REPLY_COMMAND_NOT_SUPPORTED };
  const rawHost = data.subarray(4, 4 + hostLength);
  const port = data.readUInt16BE(4 + hostLength);
  if (port === 0) return { refusal: REPLY_NOT_ALLOWED };
  if (addressType === 1 || addressType === 4) {
    const ip =
      addressType === 1
        ? NetAddress.ipv4FromBytesUnsafe(rawHost)
        : NetAddress.ipv6FromBytesUnsafe(rawHost);
    if (isUnspecifiedIp(ip)) return { refusal: REPLY_NOT_ALLOWED };
    return isLoopbackIp(ip)
      ? { kind: "loopback", port }
      : { kind: "external", host: NetAddress.formatIp(ip), ip, port };
  }
  const domain = rawHost.subarray(1).toString("latin1");
  // Reject non-ASCII, control characters, whitespace, and URL authority delimiters so ATYP=3
  // domains cannot inject HTTP CONNECT headers, truncate SOCKS4a names, or alter resolveProxy URLs.
  if (/[^\x21-\x7e]|[/?#@\\]/.test(domain)) return { refusal: REPLY_NOT_ALLOWED };
  const normalized = normalizeHostLiteral(domain.toLowerCase());
  if (normalized.length === 0) return { refusal: REPLY_NOT_ALLOWED };
  const parsedIp = NetAddress.ipFromString(normalized);
  if (
    /[[\]:]/.test(domain) &&
    (Result.isFailure(parsedIp) || parsedIp.success._tag !== "Ipv6Address")
  ) {
    return { refusal: REPLY_NOT_ALLOWED };
  }
  if (isLoopbackName(normalized)) return { kind: "loopback", port };
  if (isUnspecifiedName(normalized)) return { refusal: REPLY_NOT_ALLOWED };
  return Result.isSuccess(parsedIp)
    ? { kind: "external", host: NetAddress.formatIp(parsedIp.success), ip: parsedIp.success, port }
    : { kind: "external", host: domain, ip: null, port };
};

class LoopbackTunnelExternalDialError extends Schema.TaggedError<LoopbackTunnelExternalDialError>()(
  "LoopbackTunnelExternalDialError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

class LoopbackTunnelProxyAuthError extends Schema.TaggedError<LoopbackTunnelProxyAuthError>()(
  "LoopbackTunnelProxyAuthError",
  {},
) {
  override get message(): string {
    return "HTTP proxy CONNECT requires authentication.";
  }
}

class LoopbackTunnelProxyDeniedError extends Schema.TaggedError<LoopbackTunnelProxyDeniedError>()(
  "LoopbackTunnelProxyDeniedError",
  { statusCode: Schema.Number },
) {
  override get message(): string {
    return `HTTP proxy CONNECT denied with status ${this.statusCode}.`;
  }
}

type SystemProxyDirective =
  | { readonly kind: "direct" }
  | { readonly kind: "http" | "https"; readonly host: string; readonly port: number }
  | { readonly kind: "socks5" | "socks4"; readonly host: string; readonly port: number };

const parseHostPort = (raw: string): { readonly host: string; readonly port: number } | null => {
  const bracketed = /^\[([^\]]+)\]:(\d+)$/.exec(raw);
  if (bracketed) {
    const host = bracketed[1]!;
    const port = Number(bracketed[2]);
    if (
      Result.isFailure(NetAddress.ipv6FromString(host)) ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65_535
    ) {
      return null;
    }
    return { host, port };
  }
  const plain = /^([^:\s[\]]+):(\d+)$/.exec(raw);
  if (!plain) return null;
  const host = plain[1]!;
  const port = Number(plain[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  return { host, port };
};

/**
 * Parses Chromium's semicolon-separated `resolveProxy` response into ordered upstream hops, with
 * Chromium's own PAC meanings: `PROXY` is HTTP and a bare `SOCKS` is SOCKS4.
 */
const parseSystemProxyChain = (proxyList: string): ReadonlyArray<SystemProxyDirective> => {
  const tokens = proxyList
    .split(";")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const directives: Array<SystemProxyDirective> = [];
  for (const token of tokens) {
    const [schemeRaw = "", targetRaw = "", ...rest] = token.split(/\s+/);
    const scheme = schemeRaw.toUpperCase();
    if (scheme === "DIRECT" && targetRaw.length === 0 && rest.length === 0) {
      directives.push({ kind: "direct" });
      continue;
    }
    if (rest.length > 0 || targetRaw.length === 0) continue;
    const endpoint = parseHostPort(targetRaw);
    if (endpoint === null) continue;
    if (scheme === "PROXY") {
      directives.push({ kind: "http", ...endpoint });
    } else if (scheme === "HTTPS") {
      directives.push({ kind: "https", ...endpoint });
    } else if (scheme === "SOCKS5") {
      directives.push({ kind: "socks5", ...endpoint });
    } else if (scheme === "SOCKS4" || scheme === "SOCKS") {
      directives.push({ kind: "socks4", ...endpoint });
    }
  }
  return directives;
};

// Runs inside the connect, so the addresses checked are the ones dialled. A name that resolves to
// this machine would reach a listener here as this user's own connection.
const lookupExternal: NodeNet.LookupFunction = (hostname, options, callback) =>
  NodeDns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error !== null) return callback(error, "");
    if (addresses.some(({ address }) => isLoopbackName(address) || isUnspecifiedName(address))) {
      return callback(new Error(`${hostname} resolves to this machine.`), "");
    }
    if (options.all === true) return callback(null, addresses);
    const [first] = addresses;
    return callback(null, first?.address ?? "", first?.family);
  });

type ExternalScheme = "http" | "https";

const externalOrigin = (target: ExternalTarget, scheme: ExternalScheme): string => {
  const urlHost = NetAddress.formatUrlHostString(target.host);
  return target.port === (scheme === "https" ? 443 : 80)
    ? `${scheme}://${urlHost}`
    : `${scheme}://${urlHost}:${target.port}`;
};

interface BufferedPullState {
  readonly pull: Effect.Effect<NonEmptyReadonlyArray<Uint8Array>, Socket.SocketError>;
  buffer: Buffer;
}

// Helpers below run per-chunk inside the enclosing proxy-dialer span.
const pullIntoBuffer = Effect.fnUntraced(function* (state: BufferedPullState) {
  const chunks = yield* state.pull;
  state.buffer = Buffer.concat([state.buffer, ...chunks]);
});

const readExactBytes = Effect.fnUntraced(function* (state: BufferedPullState, count: number) {
  while (state.buffer.length < count) {
    yield* pullIntoBuffer(state);
  }
  const slice = state.buffer.subarray(0, count);
  state.buffer = state.buffer.subarray(count);
  return slice;
});

const readHttpConnectHeaders = Effect.fnUntraced(function* (state: BufferedPullState) {
  while (true) {
    const end = state.buffer.indexOf("\r\n\r\n");
    if (
      end > MAX_PROXY_HEADER_BYTES ||
      (end === -1 && state.buffer.length > MAX_PROXY_HEADER_BYTES)
    ) {
      return yield* new LoopbackTunnelExternalDialError({
        reason: "HTTP proxy response headers exceeded size limit.",
      });
    }
    if (end !== -1) {
      const headerBlock = state.buffer.subarray(0, end).toString("latin1");
      state.buffer = state.buffer.subarray(end + 4);
      return headerBlock;
    }
    yield* pullIntoBuffer(state);
  }
});

const bufferedPull = (
  state: BufferedPullState,
): Effect.Effect<NonEmptyReadonlyArray<Uint8Array>, Socket.SocketError> =>
  Effect.suspend(() => {
    if (state.buffer.length > 0) {
      const leftover = state.buffer;
      state.buffer = Buffer.alloc(0);
      return Effect.succeed([leftover] as NonEmptyReadonlyArray<Uint8Array>);
    }
    return state.pull;
  });

const finishBufferedUpstream = (state: BufferedPullState, writer: Socket.Writer) => ({
  pull: bufferedPull(state),
  writeAll: writer.writeAll,
});

const portBytes = (port: number) => {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16BE(port);
  return bytes;
};

const sendHttpConnect = Effect.fnUntraced(function* (
  state: BufferedPullState,
  writer: Socket.Writer,
  target: ExternalTarget,
) {
  const authority = `${NetAddress.formatUrlHostString(target.host)}:${target.port}`;
  yield* writer.write(
    new TextEncoder().encode(
      `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Connection: keep-alive\r\n\r\n`,
    ),
  );
  const headerBlock = yield* readHttpConnectHeaders(state);
  const statusLine = headerBlock.split("\r\n", 1)[0] ?? "";
  const statusMatch = /^HTTP\/\d+\.\d+\s+(\d{3})(?:\s|$)/i.exec(statusLine);
  const statusCode = statusMatch ? Number(statusMatch[1]) : null;
  if (statusCode === 407) return yield* new LoopbackTunnelProxyAuthError();
  if (statusCode !== null && statusCode >= 400 && statusCode < 500) {
    return yield* new LoopbackTunnelProxyDeniedError({ statusCode });
  }
  if (statusCode === null || statusCode < 200 || statusCode >= 300) {
    return yield* new LoopbackTunnelExternalDialError({
      reason:
        statusCode !== null
          ? `HTTP proxy CONNECT rejected with status ${statusCode}.`
          : "HTTP proxy CONNECT returned an invalid status line.",
    });
  }
});

const HTTP_TOKEN = "[!#$%&'*+.^_`|~\\w-]";
const HTTP_REQUEST_START = new RegExp(`^${HTTP_TOKEN}{1,32}(?:$| (?:$|[/*]))`);
// Origin-form only: an absolute-form target would let the request, not the classified SOCKS
// target, name the host a forward proxy dials.
const HTTP_REQUEST_LINE = new RegExp(`^(${HTTP_TOKEN}+) (/[\\x21-\\x7e]*|\\*) HTTP/1\\.([01])$`);
const HTTP_HEADER_LINE = new RegExp(
  `^(${HTTP_TOKEN}+):[ \\t]*([\\t\\x20-\\x7e\\x80-\\xff]*?)[ \\t]*$`,
);

interface ParsedHttpHead {
  readonly method: string;
  readonly target: string;
  readonly minorVersion: string;
  readonly lines: ReadonlyArray<string>;
  readonly bodyLength: number;
  readonly chunked: boolean;
  readonly upgrade: boolean;
}

const parseHttpHead = (headerBlock: string): ParsedHttpHead | null => {
  const [requestLine = "", ...rawLines] = headerBlock.split("\r\n");
  const match = HTTP_REQUEST_LINE.exec(requestLine);
  if (!match) return null;
  const lines: Array<string> = [];
  let contentLength: string | undefined;
  let chunked = false;
  let upgrade = false;
  for (const line of rawLines) {
    const header = HTTP_HEADER_LINE.exec(line);
    if (!header) return null;
    const name = header[1]!.toLowerCase();
    const value = header[2]!;
    if (name === "content-length") {
      if (!/^\d{1,15}$/.test(value) || (contentLength !== undefined && contentLength !== value)) {
        return null;
      }
      contentLength = value;
    } else if (name === "transfer-encoding") {
      chunked = true;
    } else if (name === "upgrade") {
      upgrade = true;
    }
    if (name !== "proxy-connection") lines.push(line);
  }
  if (chunked && contentLength !== undefined) return null;
  return {
    method: match[1]!,
    target: match[2]!,
    minorVersion: match[3]!,
    lines,
    bodyLength: Number(contentLength ?? 0),
    chunked,
    upgrade,
  };
};

const rewriteHttpHead = (head: ParsedHttpHead, origin: string): Buffer => {
  const headers = head.chunked
    ? [...head.lines.filter((line) => !/^connection:/i.test(line)), "Connection: close"]
    : head.lines;
  const path = head.target === "*" ? "" : head.target;
  return Buffer.from(
    [`${head.method} ${origin}${path} HTTP/1.${head.minorVersion}`, ...headers, "", ""].join(
      "\r\n",
    ),
    "latin1",
  );
};

/**
 * SOCKS carries no scheme, so the client's first bytes decide it before dialing: a TLS record is
 * https and a plain origin-form HTTP/1.x request without Upgrade is forwardable as http. Nothing
 * is consumed from `client.buffer`.
 */
const readClientOpening = Effect.fn("LoopbackTunnel.readClientOpening")(function* (
  client: BufferedPullState,
  port: number,
) {
  yield* pullIntoBuffer(client);
  if (client.buffer[0] === TLS_HANDSHAKE_RECORD) {
    return { scheme: "https", forwardable: false } as const;
  }
  const head = yield* Effect.gen(function* () {
    while (true) {
      if (
        client.buffer.length > 0 &&
        !HTTP_REQUEST_START.test(client.buffer.subarray(0, 40).toString("latin1"))
      ) {
        return null;
      }
      const end = client.buffer.indexOf("\r\n\r\n");
      if (
        end > MAX_REQUEST_HEAD_BYTES ||
        (end === -1 && client.buffer.length > MAX_REQUEST_HEAD_BYTES)
      ) {
        return null;
      }
      if (end !== -1) return parseHttpHead(client.buffer.subarray(0, end).toString("latin1"));
      yield* pullIntoBuffer(client);
    }
  }).pipe(Effect.timeoutOption(REQUEST_HEAD_TIMEOUT), Effect.map(Option.getOrNull));
  if (head !== null) return { scheme: "http", forwardable: !head.upgrade } as const;
  return { scheme: port === 443 ? "https" : "http", forwardable: false } as const;
});

/**
 * Rewrites each request line to absolute form, as a browser does for an HTTP proxy. Requests are
 * framed by Content-Length; chunked requests force Connection: close before passing through so
 * keep-alive reuse cannot bypass rewriting. Returns null on malformed or oversized heads.
 */
const absoluteFormRewriter = (origin: string) => {
  let head = Buffer.alloc(0);
  let bodyLeft = 0;
  let passThrough = false;
  return (chunk: Uint8Array): Array<Uint8Array> | null => {
    const out: Array<Uint8Array> = [];
    let rest = Buffer.from(chunk);
    while (rest.length > 0) {
      if (passThrough) {
        out.push(rest);
        break;
      }
      if (bodyLeft > 0) {
        const length = Math.min(bodyLeft, rest.length);
        out.push(rest.subarray(0, length));
        bodyLeft -= length;
        rest = rest.subarray(length);
        continue;
      }
      head = Buffer.concat([head, rest]);
      const end = head.indexOf("\r\n\r\n");
      if (end > MAX_REQUEST_HEAD_BYTES || (end === -1 && head.length > MAX_REQUEST_HEAD_BYTES)) {
        return null;
      }
      if (end === -1) return out;
      const parsed = parseHttpHead(head.subarray(0, end).toString("latin1"));
      if (parsed === null) return null;
      rest = head.subarray(end + 4);
      head = Buffer.alloc(0);
      out.push(rewriteHttpHead(parsed, origin));
      if (parsed.upgrade || parsed.chunked) {
        passThrough = true;
      } else {
        bodyLeft = parsed.bodyLength;
      }
    }
    return out;
  };
};

const dialHttpProxy = Effect.fn("LoopbackTunnel.dialHttpProxy")(function* (
  directive: { readonly kind: "http" | "https"; readonly host: string; readonly port: number },
  target: ExternalTarget,
  forwardable: boolean,
) {
  const socket =
    directive.kind === "https"
      ? yield* NodeSocket.makeTls({
          host: directive.host,
          port: directive.port,
          ...(Result.isFailure(NetAddress.ipFromString(directive.host))
            ? { servername: directive.host }
            : {}),
          openTimeout: CONNECT_TIMEOUT,
        })
      : yield* NodeSocket.makeNet({
          host: directive.host,
          port: directive.port,
          openTimeout: CONNECT_TIMEOUT,
        });
  const state: BufferedPullState = {
    pull: yield* Socket.readerBytes(socket),
    buffer: Buffer.alloc(0),
  };
  const writer = yield* socket.writer;
  if (!forwardable) {
    yield* sendHttpConnect(state, writer, target);
    return finishBufferedUpstream(state, writer);
  }
  const rewrite = absoluteFormRewriter(externalOrigin(target, "http"));
  const writeAll: Socket.Writer["writeAll"] = (chunks) =>
    Effect.forEach(
      chunks,
      (chunk) => {
        const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
        const rewritten = rewrite(bytes);
        if (rewritten === null) {
          return Effect.fail(
            new Socket.SocketError({
              reason: new Socket.SocketWriteError({
                cause: new LoopbackTunnelExternalDialError({
                  reason: "HTTP request could not be forwarded to the proxy.",
                }),
              }),
            }),
          );
        }
        return Effect.forEach(rewritten, (part) => writer.write(part), { discard: true });
      },
      { discard: true },
    );
  return { pull: bufferedPull(state), writeAll };
});

const dialSocks5Proxy = Effect.fn("LoopbackTunnel.dialSocks5Proxy")(function* (
  proxy: { readonly host: string; readonly port: number },
  target: ExternalTarget,
) {
  const socket = yield* NodeSocket.makeNet({
    host: proxy.host,
    port: proxy.port,
    openTimeout: CONNECT_TIMEOUT,
  });
  const state: BufferedPullState = {
    pull: yield* Socket.readerBytes(socket),
    buffer: Buffer.alloc(0),
  };
  const writer = yield* socket.writer;
  yield* writer.write(Uint8Array.of(5, 1, 0));
  const greeting = yield* readExactBytes(state, 2);
  if (greeting[0] !== 5 || greeting[1] !== 0) {
    return yield* new LoopbackTunnelExternalDialError({
      reason: "SOCKS5 proxy rejected unauthenticated greeting.",
    });
  }
  const targetAddress =
    target.ip === null
      ? Buffer.concat([Uint8Array.of(3, target.host.length), Buffer.from(target.host, "ascii")])
      : target.ip._tag === "Ipv4Address"
        ? Uint8Array.of(1, ...NetAddress.ipv4ToOctets(target.ip))
        : Uint8Array.of(4, ...NetAddress.ipv6ToOctets(target.ip));
  yield* writer.write(
    Buffer.concat([Uint8Array.of(5, 1, 0), targetAddress, portBytes(target.port)]),
  );
  const replyHeader = yield* readExactBytes(state, 4);
  if (replyHeader[0] !== 5 || replyHeader[1] !== 0) {
    return yield* new LoopbackTunnelExternalDialError({
      reason: `SOCKS5 proxy CONNECT failed (${replyHeader[1]}).`,
    });
  }
  const atyp = replyHeader[3];
  if (atyp === 1) {
    yield* readExactBytes(state, 6);
  } else if (atyp === 4) {
    yield* readExactBytes(state, 18);
  } else if (atyp === 3) {
    const lengthByte = yield* readExactBytes(state, 1);
    yield* readExactBytes(state, lengthByte[0]! + 2);
  } else {
    return yield* new LoopbackTunnelExternalDialError({
      reason: `SOCKS5 proxy returned unsupported address type ${atyp}.`,
    });
  }
  return finishBufferedUpstream(state, writer);
});

const dialSocks4Proxy = Effect.fn("LoopbackTunnel.dialSocks4Proxy")(function* (
  proxy: { readonly host: string; readonly port: number },
  target: ExternalTarget,
) {
  if (target.ip?._tag === "Ipv6Address") {
    return yield* new LoopbackTunnelExternalDialError({
      reason: "SOCKS4 does not support IPv6 targets.",
    });
  }
  const socket = yield* NodeSocket.makeNet({
    host: proxy.host,
    port: proxy.port,
    openTimeout: CONNECT_TIMEOUT,
  });
  const state: BufferedPullState = {
    pull: yield* Socket.readerBytes(socket),
    buffer: Buffer.alloc(0),
  };
  const writer = yield* socket.writer;
  const portBuf = portBytes(target.port);
  const packet =
    target.ip !== null
      ? Buffer.concat([
          Uint8Array.of(4, 1),
          portBuf,
          Uint8Array.from(NetAddress.ipv4ToOctets(target.ip)),
          Uint8Array.of(0),
        ])
      : Buffer.concat([
          Uint8Array.of(4, 1),
          portBuf,
          Uint8Array.of(0, 0, 0, 1, 0),
          Buffer.from(target.host, "ascii"),
          Uint8Array.of(0),
        ]);
  yield* writer.write(packet);
  const reply = yield* readExactBytes(state, 8);
  if (reply[0] !== 0 || reply[1] !== 90) {
    return yield* new LoopbackTunnelExternalDialError({
      reason: `SOCKS4 proxy CONNECT failed (${reply[1]}).`,
    });
  }
  return finishBufferedUpstream(state, writer);
});

/** Answers the greeting and reads the CONNECT; undefined when the client offers no usable auth. */
const readSocksRequest = Effect.fn("LoopbackTunnel.readSocksRequest")(function* (
  pull: Effect.Effect<NonEmptyReadonlyArray<Uint8Array>, Socket.SocketError>,
  writer: Socket.Writer,
) {
  let received = Buffer.alloc(0);
  let greeted = false;
  while (true) {
    received = Buffer.concat([received, ...(yield* pull)]);
    if (!greeted) {
      const methods = received[1];
      if (methods === undefined || received.length < 2 + methods) continue;
      if (received[0] !== 5 || !received.subarray(2, 2 + methods).includes(0)) {
        yield* writer.write(Uint8Array.of(5, 0xff));
        return undefined;
      }
      yield* writer.write(Uint8Array.of(5, 0));
      received = received.subarray(2 + methods);
      greeted = true;
    }
    const request = parseConnect(received);
    if (request !== undefined) return request;
  }
});

// Over an SSH forward the environment's own origin is a loopback port here, and signed asset
// URLs point at it. That port is the environment, not one of its loopback servers.
const tunnelEndpoint = (tunnelUrl: string) => {
  const url = new URL(tunnelUrl);
  return {
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port: Number(url.port || (url.protocol === "wss:" ? 443 : 80)),
  };
};

const isTunnelEndpoint = (tunnelUrl: string, port: number) => {
  const endpoint = tunnelEndpoint(tunnelUrl);
  return isLoopbackName(endpoint.host) && endpoint.port === port;
};

/** Opens a connection to the destination; `ws` pauses its socket, so a slow page slows the tunnel. */
/** Set by the environment's /api/preview/tunnel when it reached the port and nothing listens. */
const PORT_REFUSED_HEADER = "x-t3-tunnel-port-refused";

const dialDestination = Effect.fn("LoopbackTunnel.dialDestination")(function* (
  tunnelUrl: string,
  port: number,
  onPortRefused?: () => void,
) {
  if (isTunnelEndpoint(tunnelUrl, port)) {
    const endpoint = yield* NodeSocket.makeNet({
      ...tunnelEndpoint(tunnelUrl),
      openTimeout: CONNECT_TIMEOUT,
    });
    return { pull: yield* Socket.readerBytes(endpoint), writer: yield* endpoint.writer };
  }
  const url = new URL(tunnelUrl);
  url.searchParams.set("port", String(port));
  const tunnel = yield* Effect.acquireRelease(
    Effect.sync(() => {
      // Closing before the handshake finishes emits an error after Socket's listeners are gone.
      const tunnel = new NodeWS.WebSocket(url).on("error", () => undefined);
      if (onPortRefused) {
        tunnel.on("unexpected-response", (_request, response) => {
          if (response.headers[PORT_REFUSED_HEADER] !== undefined) onPortRefused();
          // Handled here, so `ws` leaves aborting the handshake to us.
          tunnel.terminate();
        });
      }
      return tunnel;
    }),
    (tunnel) => Effect.sync(() => tunnel.close()),
  );
  const socket = yield* Socket.fromWebSocket(Effect.succeed(tunnel), {
    openTimeout: CONNECT_TIMEOUT,
  });
  // Effect's WebSocket writer never waits for the send buffer; `ws` calls back once it is written.
  const sendAll = (chunks: NonEmptyReadonlyArray<Uint8Array>) =>
    Effect.callback<void>((resume) => {
      const last = chunks.length - 1;
      chunks.forEach((chunk, index) =>
        tunnel.send(chunk, index === last ? () => resume(Effect.void) : undefined),
      );
    });
  return {
    pull: yield* Socket.readerBytes(socket),
    writer: { write: (chunk: Uint8Array) => sendAll([chunk]), writeAll: sendAll },
  };
});

const TCP_TABLES = ["/proc/net/tcp", "/proc/net/tcp6"];

// Rows read `sl local_address rem_address st queues timer retransmits uid ...`, with addresses
// as HEXIP:HEXPORT and IPv4 bytes in little-endian order; tcp6 holds IPv4 as ::ffff:a.b.c.d.
const procAddresses = (ip: string, port: number) => {
  const octets = ip
    .replace(/^::ffff:/i, "")
    .split(".")
    .map(Number);
  const v4 = octets
    .reverse()
    .map((octet) => octet.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  const hexPort = port.toString(16).padStart(4, "0").toUpperCase();
  return [`${v4}:${hexPort}`, `0000000000000000FFFF0000${v4}:${hexPort}`];
};

/** The owner of the row whose local end is the client and remote end is the listener. */
const connectionOwner = (
  tables: ReadonlyArray<string>,
  client: { readonly address: string; readonly port: number },
  listener: { readonly address: string; readonly port: number },
) => {
  const clientEnds = procAddresses(client.address, client.port);
  const listenerEnds = procAddresses(listener.address, listener.port);
  for (const line of tables.flatMap((table) => table.split("\n").slice(1))) {
    const [, local, remote, , , , , uid] = line.trim().split(/\s+/);
    if (
      local !== undefined &&
      remote !== undefined &&
      clientEnds.includes(local.toUpperCase()) &&
      listenerEnds.includes(remote.toUpperCase())
    ) {
      return Number(uid);
    }
  }
  return undefined;
};

interface ConnectionEnd {
  readonly address: string;
  readonly port: number;
}

/**
 * The owner of the client's socket in `lsof -F un`, which prints a process as `p<pid>` and
 * `u<uid>`, then each of its sockets as `n<local>-><remote>`. Without root it lists this user's
 * processes only, so another user's client has no row.
 */
const lsofConnectionOwner = (output: string, client: ConnectionEnd, listener: ConnectionEnd) => {
  const socket = `n${client.address}:${client.port}->${listener.address}:${listener.port}`;
  let owner: number | undefined;
  for (const line of output.split("\n").map((line) => line.trim())) {
    if (line.startsWith("p")) owner = undefined;
    else if (line.startsWith("u")) owner = Number(line.slice(1));
    else if (line === socket) return owner;
  }
  return undefined;
};

const pump =
  /* Runs for the life of the connection; a span per direction adds no diagnostic value. */
  Effect.fnUntraced(function* (
    pull: Effect.Effect<NonEmptyReadonlyArray<Uint8Array>, Socket.SocketError>,
    writeAll: (
      chunks: NonEmptyReadonlyArray<Uint8Array>,
    ) => Effect.Effect<void, Socket.SocketError>,
  ) {
    while (true) yield* writeAll(yield* pull);
  });

export class LoopbackTunnelRouteError extends Schema.TaggedError<LoopbackTunnelRouteError>()(
  "LoopbackTunnelRouteError",
  { environmentId: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Failed to route preview traffic for environment "${this.environmentId}".`;
  }
}

export class LoopbackTunnelForwardError extends Schema.TaggedError<LoopbackTunnelForwardError>()(
  "LoopbackTunnelForwardError",
  { environmentId: Schema.String, port: Schema.Number, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Failed to forward port ${this.port} of environment "${this.environmentId}".`;
  }
}

export class LoopbackTunnelUnavailableError extends Schema.TaggedError<LoopbackTunnelUnavailableError>()(
  "LoopbackTunnelUnavailableError",
  { environmentId: Schema.String },
) {
  override get message(): string {
    return `Environment "${this.environmentId}" can't be reached through the tunnel right now.`;
  }
}

export class LoopbackTunnelSameMachineError extends Schema.TaggedError<LoopbackTunnelSameMachineError>()(
  "LoopbackTunnelSameMachineError",
  { environmentId: Schema.String, port: Schema.Number },
) {
  override get message(): string {
    return `This environment runs on this computer, so localhost:${this.port} already reaches it.`;
  }
}

export class LoopbackTunnel extends Context.Service<
  LoopbackTunnel,
  {
    /** Sends a preview session's loopback traffic to its environment, or back to this machine. */
    readonly route: (input: {
      readonly environmentId: string;
      readonly session: Electron.Session;
      readonly tunnelled: boolean;
    }) => Effect.Effect<void, LoopbackTunnelRouteError>;
    readonly resolveAccess: (input: {
      readonly requestId: string;
      readonly url: string | null;
    }) => Effect.Effect<void>;
    /** Listens on this machine's loopback, on the same port when it is free. */
    readonly forward: (input: {
      readonly environmentId: EnvironmentId;
      readonly remotePort: number;
    }) => Effect.Effect<
      DesktopPortForward,
      LoopbackTunnelForwardError | LoopbackTunnelSameMachineError | LoopbackTunnelUnavailableError
    >;
    readonly stopForward: (input: {
      readonly environmentId: EnvironmentId;
      readonly remotePort: number;
    }) => Effect.Effect<void>;
    readonly forwards: Effect.Effect<ReadonlyArray<DesktopPortForward>>;
    /** Whether the environment's loopback is this machine's, so forwarding would only loop. */
    readonly sharesLoopback: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<boolean, LoopbackTunnelUnavailableError>;
    readonly subscribeForwards: (
      listener: (forwards: ReadonlyArray<DesktopPortForward>) => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/preview/LoopbackTunnel") {}

const make = Effect.gen(function* () {
  const browserSession = yield* BrowserSession.BrowserSession;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const fileSystem = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const userId = yield* HostProcess.UserId;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const random = yield* SecureRandom.SecureRandom;
  const net = yield* NetService.NetService;
  const listenerScope = yield* Effect.scope;
  const routing = yield* Semaphore.make(1);
  const forwarding = yield* Semaphore.make(1);
  const forwarded = new Map<
    string,
    { readonly forward: DesktopPortForward; readonly scope: Scope.Closeable }
  >();
  const forwardListeners = new Set<
    (forwards: ReadonlyArray<DesktopPortForward>) => Effect.Effect<void>
  >();
  const pending = new Map<string, Deferred.Deferred<string | null>>();
  const listenerPorts = new Map<string, number>();
  const routed = new WeakSet<Electron.Session>();
  let requestCount = 0;

  // The renderer owns environment credentials and the selected route, so it is asked per
  // connection; it decides how long a ticket is reused.
  const requestAccess = Effect.fn("LoopbackTunnel.requestAccess")(function* (
    environmentId: string,
  ) {
    const window = yield* electronWindow.currentMainOrFirst;
    if (Option.isNone(window) || window.value.isDestroyed()) return null;
    const requestId = `preview-tunnel-${requestCount++}`;
    const answer = yield* Deferred.make<string | null>();
    pending.set(requestId, answer);
    window.value.webContents.send(PREVIEW_TUNNEL_ACCESS_REQUEST_CHANNEL, {
      requestId,
      environmentId,
    } as DesktopPreviewTunnelAccessRequest);
    return yield* Deferred.await(answer).pipe(
      Effect.timeoutOption(ACCESS_TIMEOUT),
      Effect.map(Option.getOrNull),
      Effect.ensuring(Effect.sync(() => pending.delete(requestId))),
    );
  });

  /** What the command printed, or nothing when it could not run or took too long. */
  const commandOutput = (command: string, args: ReadonlyArray<string>) =>
    spawner.string(ChildProcess.make(command, args, { stdin: "ignore", stderr: "ignore" })).pipe(
      Effect.timeoutOption(OWNER_LOOKUP_TIMEOUT),
      Effect.map(Option.getOrElse(() => "")),
      Effect.orElseSucceed(() => ""),
    );

  const isOwnLinuxConnection = Effect.fn("LoopbackTunnel.isOwnLinuxConnection")(function* (
    client: ConnectionEnd,
    listener: ConnectionEnd,
  ) {
    const tables = yield* Effect.forEach(TCP_TABLES, (path) =>
      fileSystem.readFileString(path).pipe(Effect.orElseSucceed(() => "")),
    );
    const owner = connectionOwner(tables, client, listener);
    return owner !== undefined && owner === userId;
  });

  const isOwnMacConnection = Effect.fn("LoopbackTunnel.isOwnMacConnection")(function* (
    client: ConnectionEnd,
    listener: ConnectionEnd,
  ) {
    const sockets = yield* commandOutput("/usr/sbin/lsof", [
      "-nP",
      `-iTCP@${client.address}:${client.port}`,
      "-F",
      "un",
    ]);
    const owner = lsofConnectionOwner(sockets, client, listener);
    return owner !== undefined && owner === userId;
  });

  // Neither Chromium's SOCKS client nor a plain forwarded port can authenticate, so on Linux and
  // macOS the tunnel serves only clients of this OS user, and a connection whose owner cannot be
  // read is refused. Windows and other platforms have no owner check.
  const isOwnConnection = Effect.fn("LoopbackTunnel.isOwnConnection")(function* () {
    if (platform !== "linux" && platform !== "darwin") return true;
    const connection = yield* Effect.serviceOption(NodeSocket.NetSocket);
    if (Option.isNone(connection)) return false;
    const { remoteAddress, remotePort, localAddress, localPort } = connection.value;
    if (!remoteAddress || !remotePort || !localAddress || !localPort) return false;
    // A dual-stack socket reports an IPv4 peer as ::ffff:a.b.c.d; the lookups print it plain.
    const plain = (address: string) => address.replace(/^::ffff:/i, "");
    const client = { address: plain(remoteAddress), port: remotePort };
    const listener = { address: plain(localAddress), port: localPort };
    return platform === "linux"
      ? yield* isOwnLinuxConnection(client, listener)
      : yield* isOwnMacConnection(client, listener);
  });

  const isOwnListenerEndpoint = (host: string, port: number) => {
    if (!isLoopbackName(host) && !isUnspecifiedName(host)) return false;
    for (const listenerPort of listenerPorts.values()) {
      if (listenerPort === port) return true;
    }
    return false;
  };

  const dialDirective = Effect.fn("LoopbackTunnel.dialDirective")(function* (
    directive: SystemProxyDirective,
    target: ExternalTarget,
    forwardable: boolean,
  ) {
    if (directive.kind === "direct") {
      const socket = yield* NodeSocket.makeNet({
        host: target.host,
        port: target.port,
        lookup: lookupExternal,
        openTimeout: CONNECT_TIMEOUT,
      });
      return {
        pull: yield* Socket.readerBytes(socket),
        writeAll: (yield* socket.writer).writeAll,
      };
    }
    if (isOwnListenerEndpoint(directive.host, directive.port)) {
      return yield* new LoopbackTunnelExternalDialError({
        reason: "System proxy resolves to loopback tunnel listener.",
      });
    }
    if (directive.kind === "http" || directive.kind === "https") {
      return yield* dialHttpProxy(directive, target, forwardable);
    }
    if (directive.kind === "socks5") {
      return yield* dialSocks5Proxy(directive, target);
    }
    return yield* dialSocks4Proxy(directive, target);
  });

  const dialExternal = Effect.fn("LoopbackTunnel.dialExternal")(function* (
    target: ExternalTarget,
    scheme: ExternalScheme,
    forwardable: boolean,
  ) {
    const scope = yield* Effect.scope;
    const proxyList = yield* browserSession.resolveSystemProxy(
      `${externalOrigin(target, scheme)}/`,
    );
    const hops = [...parseSystemProxyChain(proxyList)];
    for (const directive of hops) {
      const attemptScope = yield* Scope.fork(scope);
      const outcome = yield* dialDirective(directive, target, forwardable).pipe(
        Effect.timeout(CONNECT_TIMEOUT),
        Scope.provide(attemptScope),
        Effect.result,
      );
      if (Result.isSuccess(outcome)) return outcome.success;
      yield* Scope.close(attemptScope, Exit.void);
      // An HTTP 4xx denial (other than 407) is a terminal proxy policy decision, not a dead hop.
      if (outcome.failure._tag === "LoopbackTunnelProxyDeniedError") {
        return yield* outcome.failure;
      }
      // This client cannot answer a proxy's auth challenge (Chromium does NTLM/Negotiate), so once
      // the other hops fail, try DIRECT as the preview did before it followed the system proxy.
      if (
        outcome.failure._tag === "LoopbackTunnelProxyAuthError" &&
        !hops.some((hop) => hop.kind === "direct")
      ) {
        hops.push({ kind: "direct" });
      }
    }
    return yield* new LoopbackTunnelExternalDialError({
      reason: "All resolved system proxy hops failed.",
    });
  });

  /** Serves one SOCKS connection: loopback goes through the tunnel, the rest through the OS proxy. */
  const serve = (environmentId: string) =>
    Effect.fn("LoopbackTunnel.serve")(
      function* (socket: Socket.Socket) {
        const pull = yield* Socket.readerBytes(socket);
        const writer = yield* socket.writer;
        const request = yield* readSocksRequest(pull, writer);
        if (request === undefined) return;
        if ("refusal" in request) return yield* writer.write(socksReply(request.refusal));
        // Only the tunnel needs guarding: a direct dial never lands on this machine's loopback, so
        // an external request gives another user nothing they lack, and checking every external
        // connection would spawn `lsof` per request on macOS.
        if (request.kind === "loopback" && !(yield* isOwnConnection())) {
          return yield* writer.write(socksReply(REPLY_NOT_ALLOWED));
        }
        if (request.kind === "external") {
          // The client speaks only after SOCKS succeeds; its first bytes pick the scheme and
          // forward-vs-CONNECT mode before dialing, keeping every hop inside dialExternal's
          // failover loop.
          yield* writer.write(socksReply(REPLY_SUCCEEDED));
          const client: BufferedPullState = { pull, buffer: Buffer.alloc(0) };
          const opening = yield* readClientOpening(client, request.port);
          const upstream = yield* dialExternal(request, opening.scheme, opening.forwardable);
          return yield* Effect.raceFirst(
            pump(bufferedPull(client), upstream.writeAll),
            pump(upstream.pull, writer.writeAll),
          );
        }
        const tunnelUrl = yield* requestAccess(environmentId);
        const destination =
          tunnelUrl === null
            ? Option.none()
            : yield* dialDestination(tunnelUrl, request.port).pipe(Effect.option);
        if (Option.isNone(destination)) return yield* writer.write(socksReply(REPLY_FAILURE));
        yield* writer.write(socksReply(REPLY_SUCCEEDED));
        return yield* Effect.raceFirst(
          pump(pull, destination.value.writer.writeAll),
          pump(destination.value.pull, writer.writeAll),
        );
      },
      Effect.scoped,
      (effect) => Effect.ignoreCause(effect),
    );

  /** Serves one connection to a forwarded port; closes it when the environment is out of reach. */
  const serveForward = (environmentId: string, port: number) => {
    let active = 0;
    return Effect.fn("LoopbackTunnel.serveForward")(
      function* (socket: Socket.Socket) {
        // Acquiring the socket ties it to this scope, so returning early closes it.
        const pull = yield* Socket.readerBytes(socket);
        const writer = yield* socket.writer;
        // Closed at once, so a page hammering the port can't queue tunnels and access requests.
        if (active >= MAX_FORWARD_CONNECTIONS) return;
        active++;
        yield* Effect.addFinalizer(() => Effect.sync(() => active--));
        if (!(yield* isOwnConnection())) return;
        const tunnelUrl = yield* requestAccess(environmentId);
        if (tunnelUrl === null) return;
        const destination = yield* dialDestination(tunnelUrl, port);
        return yield* Effect.raceFirst(
          pump(pull, destination.writer.writeAll),
          pump(destination.pull, writer.writeAll),
        );
      },
      Effect.scoped,
      (effect) => Effect.ignoreCause(effect),
    );
  };

  /**
   * Whether the environment's loopback is this machine's, by tunnelling a nonce to a local probe.
   * A forward there would accept the environment's own dials and loop through the tunnel.
   */
  const sharesLoopback = Effect.fn("LoopbackTunnel.sharesLoopback")(function* (
    environmentId: string,
  ) {
    const tunnelUrl = yield* requestAccess(environmentId);
    // Without access the answer is unknown, not "another machine": a forward could loop later.
    if (tunnelUrl === null) return yield* new LoopbackTunnelUnavailableError({ environmentId });
    return yield* probeLoopback(environmentId, tunnelUrl);
  });

  /**
   * True only when the nonce reaches this machine's probe; false only on proof the environment
   * was reached and nothing listens on the probe port there. Anything else is unknown.
   */
  const probeLoopback = Effect.fn("LoopbackTunnel.probeLoopback")(
    function* (environmentId: string, tunnelUrl: string) {
      const unavailable = new LoopbackTunnelUnavailableError({ environmentId });
      const nonce = new TextEncoder().encode(yield* random.uuidV4());
      const arrived = yield* Deferred.make<void>();
      const probe = yield* NodeSocketServer.make({ port: 0, host: "127.0.0.1" });
      yield* probe
        .run(
          Effect.fnUntraced(
            function* (socket: Socket.Socket) {
              const pull = yield* Socket.readerBytes(socket);
              let received = Buffer.alloc(0);
              while (received.length < nonce.length) {
                received = Buffer.concat([received, ...(yield* pull)]);
              }
              if (received.subarray(0, nonce.length).equals(nonce)) {
                yield* Deferred.succeed(arrived, undefined);
              }
            },
            Effect.scoped,
            (effect) => Effect.ignoreCause(effect),
          ),
        )
        .pipe(Effect.forkScoped);
      let portRefused = false;
      const destination = yield* dialDestination(
        tunnelUrl,
        (probe.address as NetAddress.InetAddress).port,
        () => {
          portRefused = true;
        },
      ).pipe(Effect.option);
      if (Option.isNone(destination)) {
        if (portRefused) return false;
        return yield* unavailable;
      }
      yield* destination.value.writer.write(nonce);
      // An answer or a close means a service on another machine took the connection.
      const answer = yield* Effect.raceFirst(
        Deferred.await(arrived).pipe(Effect.as(true)),
        destination.value.pull.pipe(Effect.as(false)),
      ).pipe(Effect.timeoutOption(PROBE_TIMEOUT));
      if (Option.isNone(answer)) return yield* unavailable;
      return answer.value;
    },
    Effect.scoped,
    (effect, environmentId) =>
      effect.pipe(
        Effect.mapError((error) =>
          error._tag === "LoopbackTunnelUnavailableError"
            ? error
            : new LoopbackTunnelUnavailableError({ environmentId }),
        ),
      ),
  );

  const forwardKey = (environmentId: string, port: number) => `${environmentId}:${port}`;
  const currentForwards = () => [...forwarded.values()].map(({ forward }) => forward);
  const announceForwards = Effect.suspend(() => {
    const forwards = currentForwards();
    return Effect.forEach([...forwardListeners], (listener) => listener(forwards), {
      discard: true,
    });
  });

  // `localhost` also names ::1, and a server here on ::1 or :: does not collide with the
  // forward's 127.0.0.1 bind, so it would keep answering `localhost` in place of the forward.
  const servedOverIpv6 = (port: number) =>
    Effect.forEach(["::1", "::"], (host) => net.canListenOnHost(port, host)).pipe(
      Effect.map((free) => free.includes(false)),
    );

  const forward: LoopbackTunnel["Service"]["forward"] = Effect.fn("LoopbackTunnel.forward")(
    function* ({ environmentId, remotePort }) {
      const existing = forwarded.get(forwardKey(environmentId, remotePort));
      if (existing) return existing.forward;
      if (yield* sharesLoopback(environmentId)) {
        return yield* new LoopbackTunnelSameMachineError({ environmentId, port: remotePort });
      }
      const scope = yield* Scope.fork(listenerScope);
      const bind = (port: number, target: Scope.Scope = scope) =>
        NodeSocketServer.make({ port, host: "127.0.0.1" }).pipe(Scope.provide(target));
      // An ephemeral 127.0.0.1 port can be one an IPv6 server here already answers `localhost`
      // on. Rejected binds stay open until one is kept so the kernel cannot hand them back.
      // Only ::1 is probed: a dual-stack :: probe collides with this very 127.0.0.1 bind.
      const bindEphemeral = Effect.gen(function* () {
        const rejected = yield* Scope.fork(scope);
        for (let attempt = 0; attempt < EPHEMERAL_BIND_ATTEMPTS; attempt++) {
          const kept = yield* Scope.fork(scope);
          const server = yield* bind(0, kept);
          const port = (server.address as NetAddress.InetAddress).port;
          if (yield* net.canListenOnHost(port, "::1")) {
            yield* Scope.close(rejected, Exit.void);
            return server;
          }
          yield* Scope.addFinalizer(rejected, Scope.close(kept, Exit.void));
        }
        return yield* new NetService.NetError({
          message: "Every ephemeral port tried is already served over IPv6 here.",
        });
      });
      const server = yield* (
        (yield* servedOverIpv6(remotePort)) ? bindEphemeral : bind(remotePort)
      ).pipe(
        // Taken here, or privileged: any free port still reaches the environment's.
        Effect.catch(() => bindEphemeral),
        Effect.onError(() => Scope.close(scope, Exit.void)),
        Effect.mapError(
          (cause) => new LoopbackTunnelForwardError({ environmentId, port: remotePort, cause }),
        ),
      );
      yield* server.run(serveForward(environmentId, remotePort)).pipe(Effect.forkIn(scope));
      const forward = {
        environmentId,
        remotePort,
        localPort: (server.address as NetAddress.InetAddress).port,
      };
      forwarded.set(forwardKey(environmentId, remotePort), { forward, scope });
      yield* announceForwards;
      return forward;
    },
    forwarding.withPermits(1),
  );

  const stopForward: LoopbackTunnel["Service"]["stopForward"] = Effect.fn(
    "LoopbackTunnel.stopForward",
  )(function* ({ environmentId, remotePort }) {
    const key = forwardKey(environmentId, remotePort);
    const existing = forwarded.get(key);
    if (!existing) return;
    forwarded.delete(key);
    // Closing the scope also ends the connections it carries.
    yield* Scope.close(existing.scope, Exit.void);
    yield* announceForwards;
  }, forwarding.withPermits(1));

  const subscribeForwards: LoopbackTunnel["Service"]["subscribeForwards"] = (listener) =>
    Effect.acquireRelease(
      Effect.sync(() => forwardListeners.add(listener)),
      () => Effect.sync(() => forwardListeners.delete(listener)),
    ).pipe(Effect.asVoid);

  const listen = Effect.fn("LoopbackTunnel.listen")(function* (environmentId: string) {
    const existing = listenerPorts.get(environmentId);
    if (existing !== undefined) return existing;
    // Listeners live as long as the app: a session can be routed back through at any time.
    const server = yield* NodeSocketServer.make({ port: 0, host: "127.0.0.1" }).pipe(
      Scope.provide(listenerScope),
      Effect.mapError((cause) => new LoopbackTunnelRouteError({ environmentId, cause })),
    );
    yield* server.run(serve(environmentId)).pipe(Effect.forkIn(listenerScope));
    const port = (server.address as NetAddress.InetAddress).port;
    listenerPorts.set(environmentId, port);
    return port;
  });

  const route: LoopbackTunnel["Service"]["route"] = Effect.fn("LoopbackTunnel.route")(function* ({
    environmentId,
    session,
    tunnelled,
  }) {
    if (routed.has(session) === tunnelled) return;
    const port = tunnelled ? yield* listen(environmentId) : null;
    yield* Effect.tryPromise({
      try: async () => {
        await session.setProxy(
          port === null
            ? { mode: "system" }
            : {
                mode: "fixed_servers",
                proxyRules: `socks5://127.0.0.1:${port}`,
                // Chromium ignores PAC scripts for loopback hosts, and fixed_servers bypasses go
                // DIRECT instead of using the OS proxy. Bypass only link-local addresses so
                // external traffic enters this listener and follows the resolved system proxy.
                proxyBypassRules: "<-loopback>,169.254.0.0/16,fe80::/10",
              },
        );
        // Redirect unspecified addresses to localhost so they route through the tunnel instead of
        // being rejected by parseConnect.
        if (port === null) session.webRequest.onBeforeRequest(null);
        else {
          session.webRequest.onBeforeRequest(
            { urls: UNSPECIFIED_ADDRESS_URLS },
            sendUnspecifiedToLocalhost,
          );
        }
        await session.closeAllConnections();
      },
      catch: (cause) => new LoopbackTunnelRouteError({ environmentId, cause }),
    });
    if (tunnelled) routed.add(session);
    else routed.delete(session);
  }, routing.withPermits(1));

  const resolveAccess: LoopbackTunnel["Service"]["resolveAccess"] = ({ requestId, url }) => {
    const answer = pending.get(requestId);
    return answer ? Deferred.succeed(answer, url).pipe(Effect.asVoid) : Effect.void;
  };

  return LoopbackTunnel.of({
    route,
    resolveAccess,
    forward,
    stopForward,
    forwards: Effect.sync(currentForwards),
    sharesLoopback,
    subscribeForwards,
  });
});

export const layer = Layer.effect(LoopbackTunnel, make);
