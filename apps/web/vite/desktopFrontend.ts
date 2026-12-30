// oxlint-disable effecttsgo/node-builtin-import -- Vite's Connect middleware and its signing key run outside the Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import type * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Plugin, ViteDevServer } from "vite-plus";

import {
  DESKTOP_FRONTEND_HEADER,
  DESKTOP_FRONTEND_HEARTBEAT_MS,
  DESKTOP_FRONTEND_KEY,
  DESKTOP_FRONTEND_KEY_TYPE,
  DESKTOP_FRONTEND_MAX_BYTES,
  DESKTOP_FRONTEND_PROOF,
  DESKTOP_FRONTEND_WATCH_PATH,
  frontendFingerprint,
  frontendProof,
  isDevProxiedPath,
} from "@t3tools/shared/devProxy";

// Keep the private key outside Vite's served workspace. A new checkout at a reused path
// must not inherit the trust granted to the previous one.
function worktreeKey(root: string, directory: string) {
  const { dev, ino, birthtimeMs } = NodeFS.statSync(root);
  const id = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([root, dev, ino, birthtimeMs]))
    .digest("hex");
  const file = NodePath.join(directory, id + ".pem");
  NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!NodeFS.existsSync(file)) {
    const { privateKey } = NodeCrypto.generateKeyPairSync(DESKTOP_FRONTEND_KEY_TYPE);
    NodeFS.writeFileSync(file, privateKey.export({ format: "pem", type: "pkcs8" }), {
      flag: "wx",
      mode: 0o600,
    });
  }
  const key = NodeCrypto.createPrivateKey(NodeFS.readFileSync(file));
  const publicKey = NodeCrypto.createPublicKey(key)
    .export({ format: "der", type: "spki" })
    .toString("base64url");
  const fingerprint = frontendFingerprint(
    NodeCrypto.createHash("sha256").update(publicKey).digest("hex"),
  );
  return { key, publicKey, fingerprint };
}

const DESKTOP_FRONTEND_HMR_PATH = "/@t3code/desktop-frontend/hmr";
// How long a window may stay unreachable and still pick up its hot updates where it left off.
const HMR_RESUME_MS = 5 * 60_000;
const HMR_REPLAY_LIMIT = 512;

// Runs in the desktop renderer in place of Vite's WebSocket; it is serialised into the
// client, so it may only use its arguments and browser globals.
export function desktopHmrSocket(url: string, endpoint: URL, token: string, silence: number) {
  // oxlint-disable-next-line effecttsgo/crypto-random-uuid -- Runs in the renderer, outside Effect.
  const session = crypto.randomUUID();
  endpoint.search = String(new URLSearchParams({ token, session }));
  let source: EventSource;
  let seen = "";
  let silent: ReturnType<typeof setTimeout>;
  const leave = () => navigator.sendBeacon(endpoint + "&close");
  let sends = Promise.resolve();
  const socket = Object.assign(new EventTarget(), {
    // Vite pings this address before it reloads a page whose connection is gone.
    url,
    OPEN: 1,
    readyState: 0,
    send(data: string) {
      sends = sends.then(async () => {
        while (socket.readyState === 1) {
          const sent = await fetch(endpoint, {
            method: "POST",
            body: data,
            signal: AbortSignal.timeout(silence),
          }).catch(() => undefined);
          if (sent) return;
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      });
    },
    close() {
      if (socket.readyState === 3) return;
      socket.readyState = 3;
      clearTimeout(silent);
      source.close();
      leave();
      socket.dispatchEvent(new Event("close"));
    },
  });
  // EventSource reconnects by itself after an error and names the last message it saw. A
  // connection that stalls reports nothing, so a silent stream is replaced from that message.
  const connect = () => {
    const stream = new EventSource(endpoint + (seen && "&seen=" + seen));
    const heard = () => {
      clearTimeout(silent);
      silent = setTimeout(() => {
        stream.close();
        connect();
      }, silence);
    };
    stream.addEventListener("open", () => {
      heard();
      if (socket.readyState !== 0) return;
      socket.readyState = 1;
      socket.dispatchEvent(new Event("open"));
    });
    stream.addEventListener("ping", heard);
    stream.addEventListener("message", ({ data, lastEventId }) => {
      heard();
      seen = lastEventId;
      socket.dispatchEvent(new MessageEvent("message", { data }));
    });
    // The relay refuses a session it no longer holds; only then is the connection lost.
    stream.addEventListener("error", () => {
      if (stream.readyState === 2) socket.close();
    });
    heard();
    source = stream;
  };
  connect();
  addEventListener("pagehide", leave);
  return socket;
}

const VITE_CLIENT_PATHS = new Set(["/@vite/client", "/bundledDevClient.mjs"]);
const VITE_CLIENT_SOCKET =
  /new WebSocket\((`\$\{socketProtocol\}:\/\/\$\{socketHost\}\?token=\$\{wsToken\}`), "vite-hmr"\)/;

// A Vite client this does not recognise keeps its own socket and reloads on reconnect.
function resumableViteClient(code: string) {
  return code.replace(
    VITE_CLIENT_SOCKET,
    (_, url: string) =>
      `(${desktopHmrSocket.toString()})(${url}, new URL(${JSON.stringify(DESKTOP_FRONTEND_HMR_PATH)}, import.meta.url), wsToken, ${DESKTOP_FRONTEND_HEARTBEAT_MS * 3})`,
  );
}

type HmrSession = {
  readonly upstream: WebSocket;
  // Messages the window has not confirmed; a returning stream names the last one it saw.
  readonly replay: Array<{ readonly id: number; readonly data: string }>;
  sent: number;
  dropped: number;
  stream: NodeHttp.ServerResponse | undefined;
  expiry: NodeJS.Timeout | undefined;
};

// Vite ends a hot-update session when its socket closes: its client then reloads the page, and
// bundled dev forgets what that client has loaded. Desktop reaches Vite across networks that
// drop, so its client talks to this relay instead. The relay holds the real socket on loopback
// and replays what a returning window missed.
function hmrRelay(server: ViteDevServer) {
  const sessions = new Map<string, HmrSession>();
  const end = (id: string) => {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    clearTimeout(session.expiry);
    session.upstream.close();
    session.stream?.end();
    session.stream = undefined;
  };
  server.httpServer?.on("close", () => {
    for (const id of sessions.keys()) end(id);
  });

  const open = (id: string) => {
    const address = server.httpServer?.address();
    if (!address || typeof address === "string") return;
    const wildcard = address.address === "::" || address.address === "0.0.0.0";
    const host = wildcard ? "localhost" : address.address;
    const upstream = new WebSocket(
      `${server.config.server.https ? "wss" : "ws"}://${host.includes(":") ? `[${host}]` : host}:${address.port}${server.config.base}?token=${server.config.webSocketToken}`,
      "vite-hmr",
    );
    const session: HmrSession = {
      upstream,
      replay: [],
      sent: 0,
      dropped: 0,
      stream: undefined,
      expiry: undefined,
    };
    upstream.addEventListener("message", ({ data }) => {
      const message = { id: ++session.sent, data: String(data) };
      session.replay.push(message);
      if (session.replay.length > HMR_REPLAY_LIMIT) session.dropped = session.replay.shift()!.id;
      session.stream?.write(`id: ${message.id}\ndata: ${message.data}\n\n`);
    });
    upstream.addEventListener("close", () => {
      if (sessions.get(id) === session) end(id);
    });
    return new Promise<HmrSession | undefined>((resolve) => {
      upstream.addEventListener("open", () => {
        sessions.set(id, session);
        resolve(session);
      });
      upstream.addEventListener("error", () => resolve(undefined));
    });
  };

  return async (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => {
    const query = new URL(req.url ?? "/", "http://vite").searchParams;
    const id = query.get("session") ?? "";
    // The token already guards Vite's own socket against other pages; the desktop origin
    // is a custom scheme, so it cannot be allowed by name.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "no-store, no-transform");
    if (query.get("token") !== server.config.webSocketToken || !/^[\w-]{36}$/.test(id)) {
      res.writeHead(403).end();
      return;
    }
    if (req.method === "POST") {
      const session = sessions.get(id);
      if (query.has("close")) end(id);
      else if (session) {
        let body = "";
        for await (const chunk of req.setEncoding("utf8")) body += chunk;
        if (session.upstream.readyState === WebSocket.OPEN) session.upstream.send(body);
      }
      res.writeHead(session ? 204 : 404).end();
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405).end();
      return;
    }
    const last = req.headers["last-event-id"] ?? query.get("seen") ?? undefined;
    const seen = Number(last ?? 0);
    let session = sessions.get(id);
    // Only a window that has seen nothing may start a session: any other would miss messages.
    if (!session && last === undefined) session = await open(id);
    if (session && !(seen >= session.dropped)) {
      end(id);
      session = undefined;
    }
    if (!session) {
      res.writeHead(404).end();
      return;
    }
    clearTimeout(session.expiry);
    session.stream?.end();
    session.stream = res;
    while (session.replay[0] && session.replay[0].id <= seen) session.replay.shift();
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("retry: 1000\n\n");
    for (const message of session.replay) res.write(`id: ${message.id}\ndata: ${message.data}\n\n`);
    // The window replaces a stream it hears nothing from, and proxies close a silent one.
    const heartbeat = setInterval(
      () => res.write("event: ping\ndata: 1\n\n"),
      DESKTOP_FRONTEND_HEARTBEAT_MS,
    );
    res.on("close", () => {
      clearInterval(heartbeat);
      if (session.stream !== res) return;
      session.stream = undefined;
      session.expiry = setTimeout(() => end(id), HMR_RESUME_MS).unref();
    });
  };
}

export function desktopFrontendPlugin(
  keyDirectory = NodePath.join(NodeOS.homedir(), ".t3", "frontend-keys"),
): Plugin {
  return {
    name: "t3code:desktop-frontend",
    apply: "serve",
    configureServer(server) {
      let identity: ReturnType<typeof worktreeKey> | undefined;
      const instance = NodeCrypto.randomUUID();
      const relay = hmrRelay(server);
      server.middlewares.use((req, res, next) => {
        if (req.url?.startsWith(DESKTOP_FRONTEND_HMR_PATH + "?")) {
          // A request that breaks off mid-body must not take the dev server down with it.
          relay(req, res).catch(() => res.destroy());
          return;
        }
        const challenge = req.headers[DESKTOP_FRONTEND_HEADER];
        if (typeof challenge !== "string" || !/^[a-f0-9]{32}$/.test(challenge)) return next();
        const url = req.url ?? "/";
        if (req.method !== "GET" || isDevProxiedPath(url.split("?")[0]!)) {
          res.writeHead(404).end();
          return;
        }
        const { key, publicKey, fingerprint } = (identity ??= worktreeKey(
          server.config.root,
          keyDirectory,
        ));
        res.setHeader("Cache-Control", "no-store");
        res.setHeader(DESKTOP_FRONTEND_HEADER, instance);
        if (url === DESKTOP_FRONTEND_WATCH_PATH) {
          server.config.logger.info(`[T3 Code] Frontend fingerprint ${fingerprint}`);
          res.setHeader(DESKTOP_FRONTEND_KEY, publicKey);
          res.setHeader(
            DESKTOP_FRONTEND_PROOF,
            NodeCrypto.sign(null, frontendProof(challenge, instance), key).toString("base64url"),
          );
          // The desktop returns to its bundle as soon as this Vite process goes away.
          res.setHeader("Content-Type", "text/event-stream");
          res.setHeader("Cache-Control", "no-store, no-transform");
          res.write(": connected\n\n");
          const heartbeat = setInterval(
            () => res.write(": ping\n\n"),
            DESKTOP_FRONTEND_HEARTBEAT_MS,
          );
          res.on("close", () => clearInterval(heartbeat));
          return;
        }

        // Sign the uncompressed Vite response. Modules usually arrive in end(), but
        // static assets can be streamed. Electron checks the bytes before serving them.
        const chunks: Buffer[] = [];
        let size = 0;
        const end = res.end.bind(res);
        const writeHead = res.writeHead;
        // Vite's static file middleware calls writeHead before piping the file.
        res.writeHead = (
          status: number,
          reason?: string | NodeHttp.OutgoingHttpHeaders | NodeHttp.OutgoingHttpHeader[],
          supplied?: NodeHttp.OutgoingHttpHeaders | NodeHttp.OutgoingHttpHeader[],
        ) => {
          res.statusCode = status;
          const headers = typeof reason === "string" ? supplied : reason;
          if (Array.isArray(headers)) {
            for (let i = 0; i < headers.length; i += 2)
              res.setHeader(String(headers[i]), headers[i + 1]!);
          } else if (headers) {
            for (const [name, value] of Object.entries(headers)) {
              if (value !== undefined) res.setHeader(name, value);
            }
          }
          return res;
        };
        res.write = (
          chunk: string | Uint8Array,
          encoding?: BufferEncoding | ((error?: Error | null) => void),
          callback?: (error?: Error | null) => void,
        ) => {
          const buffer =
            typeof chunk === "string"
              ? Buffer.from(chunk, typeof encoding === "string" ? encoding : undefined)
              : Buffer.from(chunk);
          size += buffer.length;
          if (size <= DESKTOP_FRONTEND_MAX_BYTES) chunks.push(buffer);
          if (typeof encoding === "function") encoding();
          else callback?.();
          return true;
        };
        res.end = (
          chunk?: string | Uint8Array | (() => void),
          encoding?: BufferEncoding | (() => void),
          callback?: () => void,
        ) => {
          if (chunk != null && typeof chunk !== "function")
            res.write(chunk, typeof encoding === "string" ? encoding : "utf8");
          res.writeHead = writeHead;
          if (size > DESKTOP_FRONTEND_MAX_BYTES) {
            chunks.length = 0;
            res.statusCode = 502;
            res.removeHeader("Content-Length");
          }
          let body = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
          if (VITE_CLIENT_PATHS.has(url.split("?")[0]!) && res.statusCode === 200) {
            body = Buffer.from(resumableViteClient(body.toString()));
            res.removeHeader("Content-Length");
          }
          const type = String(res.getHeader("Content-Type") ?? "");
          const digest = NodeCrypto.createHash("sha256").update(body).digest("hex");
          const proof = frontendProof(challenge, instance, url, res.statusCode, type, digest);
          res.setHeader(
            DESKTOP_FRONTEND_PROOF,
            NodeCrypto.sign(null, proof, key).toString("base64url"),
          );
          return end(
            body,
            typeof chunk === "function"
              ? chunk
              : typeof encoding === "function"
                ? encoding
                : callback,
          );
        };
        next();
      });
    },
  };
}
