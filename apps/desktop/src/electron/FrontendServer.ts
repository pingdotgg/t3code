// oxlint-disable effecttsgo/node-builtin-import -- Electron verifies signed Vite responses with Node's ML-DSA implementation.
import * as NodeCrypto from "node:crypto";

import {
  DESKTOP_FRONTEND_HEADER,
  DESKTOP_FRONTEND_HEARTBEAT_MS,
  DESKTOP_FRONTEND_KEY,
  DESKTOP_FRONTEND_KEY_TYPE,
  DESKTOP_FRONTEND_MAX_BYTES,
  DESKTOP_FRONTEND_PROOF,
  DESKTOP_FRONTEND_WATCH_PATH,
  desktopViteClient,
  frontendFingerprint,
  frontendProof,
  isDevProxiedPath,
} from "@t3tools/shared/devProxy";
import { isPrivateNetworkHost, isWildcardHost } from "@t3tools/shared/hostClassification";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Electron from "electron";

type ServerIdentity = { readonly instance: string; readonly key: NodeCrypto.KeyObject };

export type ProxySource = { readonly targetOrigin: URL; readonly identity?: ServerIdentity };

class ElectronProtocolFetchError extends Schema.TaggedError<ElectronProtocolFetchError>()(
  "ElectronProtocolFetchError",
  { cause: Schema.Defect() },
) {}

const netFetch = (url: string, init: RequestInit) =>
  Effect.tryPromise({
    try: (signal) =>
      Electron.net.fetch(url, {
        ...init,
        signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal,
      }),
    catch: (cause) => new ElectronProtocolFetchError({ cause }),
  });

const fetchWithTransientRetry = (url: string, init: RequestInit) =>
  netFetch(url, init).pipe(
    Effect.retry({ schedule: Schedule.exponential("50 millis", 3), times: 2 }),
  );

const readLimited = (body: ReadableStream<Uint8Array> | null) =>
  Effect.tryPromise({
    try: async (signal) => {
      if (!body) return new Uint8Array();
      const reader = body.getReader();
      signal.addEventListener("abort", () => void reader.cancel().catch(() => {}), { once: true });
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return Buffer.concat(chunks);
        size += value.byteLength;
        if (size > DESKTOP_FRONTEND_MAX_BYTES) {
          await reader.cancel();
          return;
        }
        chunks.push(value);
      }
    },
    catch: (cause) => new ElectronProtocolFetchError({ cause }),
  });

// A stalled dev server must still let the protocol answer with the recovery page.
const withDeadline = <A>(effect: Effect.Effect<A, ElectronProtocolFetchError>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () => Effect.fail(new ElectronProtocolFetchError({ cause: "Timed out" })),
    }),
  );

const frontendRequest = {
  credentials: "omit",
  redirect: "error",
  cache: "no-store",
} satisfies RequestInit;

function frontendOrigin(value: string) {
  if (!/^https?:\/\/[^\s\\/?#@]+\/?$/i.test(value)) return;
  const url = URL.parse(value);
  if (!url || url.port === "0" || isWildcardHost(url.hostname)) return;
  if (!isPrivateNetworkHost(url.hostname) && !url.hostname.endsWith(".lan")) return;
  if (url.hostname === "localhost" && url.protocol === "http:") url.hostname = "127.0.0.1";
  return url;
}

function verifyServer(headers: Headers, challenge: string) {
  const instance = headers.get(DESKTOP_FRONTEND_HEADER);
  const publicKey = headers.get(DESKTOP_FRONTEND_KEY);
  const signature = headers.get(DESKTOP_FRONTEND_PROOF);
  if (!instance || !publicKey || !signature || !/^[\w-]{1,4096}$/.test(publicKey)) return;
  try {
    const key = NodeCrypto.createPublicKey({
      key: Buffer.from(publicKey, "base64url"),
      format: "der",
      type: "spki",
    });
    if (
      key.asymmetricKeyType === DESKTOP_FRONTEND_KEY_TYPE &&
      NodeCrypto.verify(
        null,
        frontendProof(challenge, instance),
        key,
        Buffer.from(signature, "base64url"),
      )
    ) {
      return { publicKey, identity: { key, instance } };
    }
  } catch {
    return;
  }
}

export const serverFingerprint = (publicKey: string) =>
  frontendFingerprint(NodeCrypto.createHash("sha256").update(publicKey).digest("hex"));

export const openDevFrontend = Effect.fn("desktop.protocol.openDevFrontend")(function* (frontend: {
  readonly server: string;
  readonly publicKey?: string;
}) {
  const targetOrigin = frontendOrigin(frontend.server);
  if (!targetOrigin) return;
  const challenge = NodeCrypto.randomBytes(16).toString("hex");
  // Cancelling only the response body leaves Electron's socket open, and Chromium
  // allows six per host. Closing this scope aborts the request.
  const connection = yield* Scope.make();
  const signal = yield* Effect.abortSignal.pipe(Scope.provide(connection));
  const cancel = Scope.close(connection, Exit.void);
  const response = yield* netFetch(new URL(DESKTOP_FRONTEND_WATCH_PATH, targetOrigin).href, {
    ...frontendRequest,
    signal,
    headers: { [DESKTOP_FRONTEND_HEADER]: challenge },
  }).pipe(
    Effect.timeout("3 seconds"),
    Effect.orElseSucceed(() => null),
  );
  if (!response?.body) return;
  const body = response.body;
  const verified = verifyServer(response.headers, challenge);
  if (
    !response.ok ||
    response.redirected ||
    !verified ||
    (frontend.publicKey !== undefined && frontend.publicKey !== verified.publicKey)
  ) {
    yield* cancel;
    return;
  }
  return {
    source: { targetOrigin, identity: verified.identity },
    selection: { server: targetOrigin.origin, publicKey: verified.publicKey },
    cancel,
    watch: Stream.fromReadableStream({ evaluate: () => body, onError: () => undefined }).pipe(
      Stream.timeout(DESKTOP_FRONTEND_HEARTBEAT_MS * 3),
      Stream.runDrain,
      Effect.ignore,
      Effect.ensuring(cancel),
    ),
  };
});

// Untraced: it runs inside proxyRequest's span.
const proxySigned = Effect.fnUntraced(function* (
  request: Request,
  targetUrl: URL,
  identity: ServerIdentity,
) {
  const challenge = NodeCrypto.randomBytes(16).toString("hex");
  const response = yield* fetchWithTransientRetry(targetUrl.href, {
    ...frontendRequest,
    headers: {
      [DESKTOP_FRONTEND_HEADER]: challenge,
      accept: request.headers.get("accept") ?? "*/*",
    },
  });
  const { instance, key } = identity;
  const type = response.headers.get("content-type") ?? "";
  const signature = response.headers.get(DESKTOP_FRONTEND_PROOF);
  if (
    response.redirected ||
    response.headers.get(DESKTOP_FRONTEND_HEADER) !== instance ||
    !signature
  ) {
    yield* Effect.promise(() => response.body?.cancel().catch(() => {}) ?? Promise.resolve());
    return new Response(null, { status: 503 });
  }
  const bytes = yield* readLimited(response.body);
  if (!bytes) return new Response(null, { status: 502 });
  const digest = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
  const proof = frontendProof(
    challenge,
    instance,
    targetUrl.pathname + targetUrl.search,
    response.status,
    type,
    digest,
  );
  if (!NodeCrypto.verify(null, proof, key, Buffer.from(signature, "base64url"))) {
    return new Response(null, { status: 503 });
  }
  const viteClient =
    targetUrl.pathname === "/@vite/client" || targetUrl.pathname === "/bundledDevClient.mjs";
  const body =
    viteClient && response.ok
      ? desktopViteClient(new TextDecoder().decode(bytes), targetUrl)
      : bytes;
  return new Response(response.body === null ? null : body, {
    status: response.status,
    headers: {
      "Content-Type": type,
      "Cache-Control": "no-store",
    },
  });
});

export const proxyRequest = Effect.fn("desktop.protocol.proxyRequest")(function* (
  request: Request,
  source: ProxySource,
  desktopHost: string,
) {
  const requestUrl = new URL(request.url);
  if (requestUrl.host !== desktopHost) {
    return new Response(null, { status: 404 });
  }

  // Assign the path so leading slashes cannot replace the configured host.
  const targetUrl = new URL(source.targetOrigin);
  targetUrl.pathname = requestUrl.pathname;
  targetUrl.search = requestUrl.search;
  if (source.identity) {
    if (
      request.method !== "GET" ||
      isDevProxiedPath(targetUrl.pathname) ||
      targetUrl.pathname === DESKTOP_FRONTEND_WATCH_PATH
    ) {
      return new Response(null, { status: 404 });
    }
    return yield* withDeadline(proxySigned(request, targetUrl, source.identity));
  }

  const headers = new Headers(request.headers);
  const headersToRemove: string[] = [];
  for (const name of headers.keys()) {
    if (
      name === "host" ||
      name === "origin" ||
      name === "referer" ||
      name === "connection" ||
      name === "content-length" ||
      name === "accept-encoding" ||
      name === "upgrade-insecure-requests" ||
      name.startsWith("sec-fetch-")
    ) {
      headersToRemove.push(name);
    }
  }
  for (const name of headersToRemove) {
    headers.delete(name);
  }
  const init: RequestInit = {
    method: request.method,
    headers,
  };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
    (init as RequestInit & { duplex: "half" }).duplex = "half";
  }
  return request.method === "GET" || request.method === "HEAD"
    ? yield* fetchWithTransientRetry(targetUrl.toString(), init)
    : yield* netFetch(targetUrl.toString(), init);
});
