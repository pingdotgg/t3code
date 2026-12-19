// oxlint-disable effecttsgo/node-builtin-import -- Vite's Connect middleware and its signing key run outside the Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import type * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { HotPayload, Plugin } from "vite-plus";

import {
  DESKTOP_FRONTEND_HEADER,
  DESKTOP_FRONTEND_HEARTBEAT_MS,
  DESKTOP_FRONTEND_KEY,
  DESKTOP_FRONTEND_KEY_TYPE,
  DESKTOP_FRONTEND_MAX_BYTES,
  DESKTOP_FRONTEND_PROOF,
  DESKTOP_FRONTEND_VERSION_EVENT,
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

export function desktopFrontendPlugin(
  keyDirectory = NodePath.join(NodeOS.homedir(), ".t3", "frontend-keys"),
): Plugin {
  return {
    name: "t3code:desktop-frontend",
    apply: "serve",
    configureServer(server) {
      let identity: ReturnType<typeof worktreeKey> | undefined;
      const instance = NodeCrypto.randomUUID();
      // Each update is followed by the new count on the same socket, so a page that
      // reconnects and hears the same count has applied every update.
      const hot = server.environments.client.hot;
      const send = hot.send.bind(hot);
      let version = 0;
      const versionPayload = () =>
        ({ type: "custom", event: DESKTOP_FRONTEND_VERSION_EVENT, data: version }) as const;
      hot.send = ((payload: HotPayload | string, data?: unknown) => {
        if (typeof payload === "string") return send(payload, data);
        send(payload);
        if (payload.type === "update" || payload.type === "full-reload") {
          version++;
          send(versionPayload());
        }
      }) as typeof hot.send;
      hot.on("vite:client:connect", (_data, client) => client.send(versionPayload()));
      server.middlewares.use((req, res, next) => {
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
          const body = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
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
