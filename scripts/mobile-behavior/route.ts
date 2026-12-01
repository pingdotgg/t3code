// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - the route owns sockets, timers and openssl.
/**
 * The route the app pairs over, in front of the test server: optional TLS, then an optional delay.
 * The harness's own calls skip it and reach the server on loopback.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class RouteError extends Schema.TaggedError<RouteError>()("RouteError", {
  message: Schema.String,
}) {}

export const freePort = () =>
  Effect.callback<number>((resume) => {
    const server = NodeNet.createServer();
    server.listen(0, () => {
      const address = server.address();
      server.close(() =>
        resume(Effect.succeed(typeof address === "object" && address ? address.port : 0)),
      );
    });
  });

/**
 * A TCP proxy to `target` that holds every chunk for `latencyMs` in each direction, and a new
 * connection's first bytes for one more round trip, as its TCP handshake would cost. It stands in
 * for a relay or cellular route; the port it listens on lives as long as the caller's scope.
 */
export const latencyProxy = Effect.fn("route.latencyProxy")(function* (
  target: number,
  latencyMs: number,
) {
  const port = yield* freePort();
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const sockets = new Set<NodeNet.Socket>();
      // Without noDelay, Nagle holds TLS's small records for a delayed ACK on top of the delay.
      // Half-open, so one side's end does not close the other side's delayed bytes.
      const server = NodeNet.createServer({ noDelay: true, allowHalfOpen: true }, (client) => {
        const upstream = NodeNet.connect({
          port: target,
          host: "127.0.0.1",
          noDelay: true,
          allowHalfOpen: true,
        });
        const opened = performance.now();
        for (const [from, to] of [
          [client, upstream],
          [upstream, client],
        ] as const) {
          sockets.add(from);
          let lastWriteAt = 0;
          from.on("data", (chunk) => {
            // Timers of one length fire in the order set, so chunks keep their order.
            const handshake =
              from === client ? Math.max(0, opened + 2 * latencyMs - performance.now()) : 0;
            lastWriteAt = performance.now() + latencyMs + handshake;
            setTimeout(() => to.writable && to.write(chunk), latencyMs + handshake);
          });
          // The first bytes wait one more round trip, so the end must not pass them.
          from.on("end", () =>
            setTimeout(() => to.end(), Math.max(latencyMs, lastWriteAt - performance.now() + 1)),
          );
          from.on("error", () => to.destroy());
          from.on("close", () => sockets.delete(from));
        }
      });
      server.listen(port, "0.0.0.0");
      return { server, sockets };
    }),
    ({ server, sockets }) =>
      Effect.sync(() => {
        server.close();
        for (const socket of sockets) socket.destroy();
      }),
  );
  return port;
});

const openssl = (args: ReadonlyArray<string>) =>
  Effect.try({
    try: () => {
      const result = NodeChildProcess.spawnSync("openssl", args, { encoding: "utf8" });
      if (result.status !== 0) throw new Error(result.error?.message ?? result.stderr);
    },
    catch: (cause) => new RouteError({ message: `openssl ${args[0]} failed: ${cause}` }),
  });

/** A P-256 key only its owner can read. */
const newKey = (file: string) =>
  Effect.sync(() => NodeFS.writeFileSync(file, "", { mode: 0o600 })).pipe(
    Effect.andThen(openssl(["ecparam", "-genkey", "-name", "prime256v1", "-noout", "-out", file])),
    Effect.andThen(Effect.sync(() => NodeFS.chmodSync(file, 0o600))),
  );

/** Signs `csr` into `out` with `extensions`, by `ca` or else by its own key. */
const sign = Effect.fn("route.sign")(function* (input: {
  readonly dir: string;
  readonly name: string;
  readonly key: string;
  readonly subject: string;
  readonly extensions: string;
  readonly days: number;
  readonly ca?: { readonly cert: string; readonly key: string };
}) {
  const csr = NodePath.join(input.dir, `${input.name}.csr`);
  const ext = NodePath.join(input.dir, `${input.name}.ext`);
  const out = NodePath.join(input.dir, `${input.name}.pem`);
  NodeFS.writeFileSync(ext, input.extensions);
  yield* openssl(["req", "-new", "-key", input.key, "-subj", input.subject, "-out", csr]);
  yield* openssl([
    "x509",
    "-req",
    "-in",
    csr,
    ...(input.ca ? ["-CA", input.ca.cert, "-CAkey", input.ca.key] : ["-signkey", input.key]),
    "-set_serial",
    `0x1${NodeCrypto.randomBytes(8).toString("hex")}`,
    "-days",
    String(input.days),
    "-sha256",
    "-extfile",
    ext,
    "-out",
    `${out}.tmp`,
  ]);
  // Renamed last, so a failed run never leaves a certificate that looks whole.
  NodeFS.renameSync(`${out}.tmp`, out);
  NodeFS.rmSync(csr);
  NodeFS.rmSync(ext);
  return out;
});

/**
 * The root CA in `caDir`, made on first use and reused after, so a simulator trusts it once.
 * Its key never leaves `caDir`.
 */
export const ensureCa = Effect.fn("route.ensureCa")(function* (caDir: string) {
  const cert = NodePath.join(caDir, "ca.pem");
  const key = NodePath.join(caDir, "ca-key.pem");
  if (NodeFS.existsSync(cert) && NodeFS.existsSync(key)) return { cert, key };
  NodeFS.mkdirSync(caDir, { recursive: true });
  yield* newKey(key);
  yield* sign({
    dir: caDir,
    name: "ca",
    key,
    subject: "/CN=T3 Code benchmark root (throwaway)",
    extensions: "basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n",
    days: 3650,
  });
  return { cert, key };
});

/** The once-per-simulator command that makes iOS trust `caCert`, run on the Mac that hosts it. */
export const trustCommand = (caCert: string) =>
  `xcrun simctl keychain <udid> add-root-cert ${caCert}`;

export interface Certificates {
  readonly caCert: string;
  readonly cert: string;
  readonly key: string;
}

/**
 * A leaf for `host` in `dir`, signed by the CA in `caDir`. iOS takes a leaf only with the host
 * as a subject alternative name (an IP SAN for an address), serverAuth, and at most 825 days.
 */
export const leafCertificate = Effect.fn("route.leafCertificate")(function* (input: {
  readonly dir: string;
  readonly caDir: string;
  readonly host: string;
}) {
  const ca = yield* ensureCa(input.caDir);
  NodeFS.mkdirSync(input.dir, { recursive: true });
  const key = NodePath.join(input.dir, "server-key.pem");
  yield* newKey(key);
  const cert = yield* sign({
    dir: input.dir,
    name: "server",
    key,
    subject: `/CN=${input.host}`,
    extensions: [
      `subjectAltName=${NodeNet.isIP(input.host) ? "IP" : "DNS"}:${input.host}`,
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature",
      "extendedKeyUsage=serverAuth",
      "",
    ].join("\n"),
    days: 30,
    ca,
  });
  return { caCert: ca.cert, cert, key } satisfies Certificates;
});

const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding"]);

/**
 * Ends TLS 1.3 and forwards each request and WebSocket upgrade to `target` on loopback with
 * `X-Forwarded-Proto: https`, as Tailscale Serve does: the server checks DPoP proofs and builds
 * pairing URLs against it. HTTP/1.1 only, since Node offers no h2 here.
 */
export const tlsProxy = Effect.fn("route.tlsProxy")(function* (
  target: number,
  certificates: Certificates,
  listenHost: string,
) {
  const port = yield* freePort();
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const sockets = new Set<NodeNet.Socket>();
      const track = (socket: NodeNet.Socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
      };
      const agent = new NodeHttp.Agent({ keepAlive: true });
      const server = NodeHttps.createServer(
        {
          key: NodeFS.readFileSync(certificates.key),
          cert: NodeFS.readFileSync(certificates.cert),
          minVersion: "TLSv1.3",
        },
        (request, response) => {
          const upstream = NodeHttp.request(
            {
              host: "127.0.0.1",
              port: target,
              method: request.method,
              path: request.url,
              headers: { ...request.headers, "x-forwarded-proto": "https" },
              agent,
            },
            (reply) => {
              const headers = Object.fromEntries(
                Object.entries(reply.headers).filter(([name]) => !HOP_BY_HOP.has(name)),
              );
              response.writeHead(reply.statusCode ?? 502, headers);
              reply.on("error", () => response.destroy());
              reply.pipe(response);
            },
          );
          upstream.on("error", () => response.destroy());
          request.on("error", () => upstream.destroy());
          request.pipe(upstream);
        },
      );
      server.on("connection", track);
      server.on("upgrade", (request: NodeHttp.IncomingMessage, client: NodeNet.Socket, head) => {
        const upstream = NodeNet.connect(target, "127.0.0.1");
        track(upstream);
        const lines = [`${request.method} ${request.url} HTTP/${request.httpVersion}`];
        for (let index = 0; index < request.rawHeaders.length; index += 2) {
          if (request.rawHeaders[index]?.toLowerCase() === "x-forwarded-proto") continue;
          lines.push(`${request.rawHeaders[index]}: ${request.rawHeaders[index + 1]}`);
        }
        lines.push("X-Forwarded-Proto: https", "", "");
        upstream.write(lines.join("\r\n"));
        upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
        upstream.on("error", () => client.destroy());
        client.on("error", () => upstream.destroy());
      });
      server.listen(port, listenHost);
      return { server, agent, sockets };
    }),
    ({ server, agent, sockets }) =>
      Effect.sync(() => {
        server.close();
        agent.destroy();
        for (const socket of sockets) socket.destroy();
      }),
  );
  return port;
});

export interface RouteOptions {
  /** One-way delay, in ms, on every chunk; a new connection waits one more round trip. */
  readonly latencyMs?: number;
  /** Serves the route over TLS, with a leaf for `host` in `certDir` signed by the CA in `caDir`. */
  readonly https?: { readonly caDir: string; readonly certDir: string; readonly host: string };
}

/**
 * Starts the device's route to `target` in the caller's scope. The delay sits on the encrypted
 * bytes, so the TLS 1.3 handshake costs one real round trip on top of TCP's modeled one.
 */
export const deviceRoute = Effect.fn("route.device")(function* (
  target: number,
  options: RouteOptions,
) {
  let port = target;
  if (options.https) {
    const certificates = yield* leafCertificate({
      dir: options.https.certDir,
      caDir: options.https.caDir,
      host: options.https.host,
    });
    port = yield* tlsProxy(port, certificates, options.latencyMs ? "127.0.0.1" : "0.0.0.0");
  }
  if (options.latencyMs) port = yield* latencyProxy(port, options.latencyMs);
  return { scheme: options.https ? "https" : "http", port } as const;
});
