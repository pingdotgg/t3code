// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-fetch -- starts real processes and plays the browsers that reach them.
/** The production server as its own process, linked to the real cloud, and the people who use it. */
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeTls from "node:tls";
import * as NodeUtil from "node:util";

import { WebSocket } from "@effect/platform-node/NodeWS";
import {
  type Cloud,
  type CloudUser,
  makeDpopKey,
  startCloud,
} from "@cabricode/cloud/testkit/cloudServer";
import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
} from "@t3tools/contracts/auth";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "@t3tools/contracts/environment";
import type { RelayEnvironmentLinkResponse } from "@t3tools/contracts/relay";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import { SPEECH_STREAM_PATH } from "@t3tools/contracts/speech";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

const { once } = NodeEvents.EventEmitter;
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const REPO = NodePath.resolve(import.meta.dirname, "../../..");
const SERVER = NodePath.join(REPO, "apps/server/src/bin.ts");
/** Nothing listens here. Naming a dev URL is what turns the free replay agent on. */
const DEV_URL = "http://127.0.0.1:9";

const listen = async (server: NodeNet.Server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as NodeNet.AddressInfo).port;
};
const freePort = async () => {
  const server = NodeNet.createServer();
  const port = await listen(server);
  server.close();
  return port;
};

/** The cloud behind a TLS front on localhost, because a server links to no other kind of address. */
export const startSecureCloud = async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cabricode-host-"));
  const [keyPath, certPath] = [NodePath.join(directory, "key"), NodePath.join(directory, "cert")];
  const options = `req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj /CN=localhost -addext subjectAltName=DNS:localhost`;
  await execFile("openssl", [...options.split(" "), "-keyout", keyPath, "-out", certPath]);
  let cloudPort = 0;
  const front = NodeTls.createServer(
    { key: await NodeFSP.readFile(keyPath), cert: await NodeFSP.readFile(certPath) },
    (visitor) => {
      const inner = NodeNet.connect(cloudPort, "127.0.0.1");
      visitor.pipe(inner);
      inner.pipe(visitor);
      for (const [socket, other] of [
        [visitor, inner],
        [inner, visitor],
      ] as const) {
        socket.on("error", () => other.destroy());
        socket.on("close", () => other.destroy());
      }
    },
  );
  const publicOrigin = `https://localhost:${await listen(front)}`;
  const cloud = await startCloud({ allowPublicSignup: true, publicOrigin });
  cloudPort = cloud.port;
  return {
    cloud,
    publicOrigin,
    directory,
    certPath,
    stop: async () => {
      front.close();
      await cloud.stop();
      await NodeFSP.rm(directory, { recursive: true, force: true });
    },
  };
};
export type SecureCloud = Awaited<ReturnType<typeof startSecureCloud>>;

const ticketPath = (use: "rpc" | "media") => `/api/auth/websocket-ticket/${use}`;
const socketPath = (wsTicket: string, dpop?: string) =>
  `/ws?${new URLSearchParams({
    [ORCHESTRATION_PROTOCOL_QUERY_PARAM]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
    wsTicket,
    ...(dpop && { dpop }),
  })}`;

/** The typed RPC client over one real WebSocket. `closed` is when that socket ends. */
const connectRpc = async (openSocket: () => WebSocket) => {
  const closed = Promise.withResolvers<number>();
  const scope = Scope.makeUnsafe();
  const layerProtocol = RpcClient.layerProtocolSocket().pipe(
    Layer.provide(Socket.layerWebSocket("ws://machine/ws")),
    Layer.provide(
      Layer.succeed(Socket.WebSocketConstructor, () => {
        const socket = openSocket();
        socket.on("close", closed.resolve);
        return socket as unknown as globalThis.WebSocket;
      }),
    ),
    Layer.provide(RpcSerialization.layerJson),
  );
  const client = await Effect.runPromise(
    Effect.gen(function* () {
      const protocol = yield* Layer.build(layerProtocol);
      return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
    }).pipe(Scope.provide(scope)),
  );
  return {
    client,
    closed: closed.promise,
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
};
export type Rpc = Awaited<ReturnType<typeof connectRpc>>;

/** A server with its own home and nothing in it. It is this process's child until `stop`. */
export const startHost = async ({ publicOrigin, directory, certPath }: SecureCloud) => {
  const home = await NodeFSP.mkdtemp(NodePath.join(directory, "home-"));
  const bin = NodePath.join(home, "bin");
  const workspace = NodePath.join(home, "workspace");
  await Promise.all([bin, workspace].map((path) => NodeFSP.mkdir(path)));
  // Only this node: the real agent CLIs of whoever runs the tests stay out of it.
  await NodeFSP.symlink(process.execPath, NodePath.join(bin, "node"));
  await NodeFSP.writeFile(NodePath.join(workspace, "README.md"), "hello\n");
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: home,
    SHELL: "/bin/sh",
    NODE_EXTRA_CA_CERTS: certPath,
    T3CODE_TELEMETRY_ENABLED: "false",
  };
  const port = await freePort();
  const local = `http://127.0.0.1:${port}`;
  const place = ["--base-dir", NodePath.join(home, "data"), "--dev-url", DEV_URL];

  let child: NodeChildProcess.ChildProcess | undefined;
  const start = async () => {
    const args = [SERVER, "serve", "--host", "127.0.0.1", "--port", String(port), ...place];
    const running = NodeChildProcess.spawn(process.execPath, args, {
      cwd: workspace,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = running;
    let output = "";
    for (const stream of [running.stdout, running.stderr]) {
      stream.on("data", (chunk) => (output = (output + chunk).slice(-4_000)));
    }
    for (;;) {
      if (running.exitCode !== null) throw new Error(`The server did not start:\n${output}`);
      const up = await fetch(`${local}/.well-known/t3/environment`).catch(() => null);
      if (up?.ok) return (await up.json()) as { environmentId: string };
      await NodeTimersPromises.setTimeout(50);
    }
  };
  /** Ends the process and keeps its data, as a machine that goes offline does. */
  const goOffline = async () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    const forced = setTimeout(() => child?.kill("SIGKILL"), 5_000);
    await exited;
    clearTimeout(forced);
  };

  const { environmentId } = await start();
  const scopes = [
    "orchestration:read",
    "orchestration:operate",
    "settings:write",
    "access:write",
    "relay:write",
    "relay:configure",
  ].flatMap((scope) => ["--scope", scope]);
  const issued = await execFile(
    process.execPath,
    [SERVER, "auth", "session", "issue", "--token-only", ...scopes, ...place],
    { env },
  );
  const localToken = issued.stdout.trim();
  /** A request to the machine itself, by the person who sits at it. */
  const asLocalUser = async (method: string, path: string, body?: object) => {
    const response = await fetch(`${local}${path}`, {
      method,
      headers: { authorization: `Bearer ${localToken}`, "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
    return JSON.parse(text);
  };

  /** Links the machine to the account the way the web app does. */
  const link = async (user: CloudUser) => {
    const capabilities = {
      notificationsEnabled: false,
      liveActivitiesEnabled: false,
      managedTunnelsEnabled: true,
    };
    const { challenge } = (
      await user.api("POST", "/v1/client/environment-link-challenges", capabilities)
    ).json;
    const proof = await asLocalUser("POST", "/api/connect/link-proof", {
      challenge,
      relayIssuer: publicOrigin,
      endpoint: {
        httpBaseUrl: local,
        wsBaseUrl: `ws://127.0.0.1:${port}/ws`,
        providerKind: "cloudflare_tunnel",
      },
      origin: { localHttpHost: "127.0.0.1", localHttpPort: port },
    });
    const reply = await user.api("POST", "/v1/client/environment-links", {
      ...capabilities,
      proof,
    });
    if (reply.status !== 200) throw new Error(`Linking failed: ${reply.text}`);
    const linked = reply.json as RelayEnvironmentLinkResponse;
    await asLocalUser("POST", "/api/connect/relay-config", {
      relayUrl: publicOrigin,
      relayIssuer: linked.relayIssuer,
      cloudUserId: linked.cloudUserId,
      environmentCredential: linked.environmentCredential,
      cloudMintPublicKey: linked.cloudMintPublicKey,
      endpointRuntime: linked.endpointRuntime,
    });
    return linked;
  };

  /** The app on the machine itself, which no cloud account is behind. */
  const openLocalRpc = async () => {
    const { ticket } = await asLocalUser("POST", ticketPath("rpc"));
    return connectRpc(() => new WebSocket(`ws://127.0.0.1:${port}${socketPath(ticket)}`));
  };

  return { environmentId, workspace, asLocalUser, openLocalRpc, link, start, goOffline };
};
export type Host = Awaited<ReturnType<typeof startHost>>;

/** Someone's browser: one device key, and the requests it makes to a machine through the cloud. */
export const makeBrowser = (cloud: Cloud, publicOrigin: string) => {
  const key = makeDpopKey(publicOrigin);
  const dial = (endpoint: string) => {
    const { host, origin } = new URL(endpoint);
    const request = (
      method: string,
      path: string,
      options: { readonly token?: string; readonly body?: object; readonly form?: object } = {},
    ) => {
      const { token, body, form } = options;
      return cloud.send(method, path, {
        host,
        headers: {
          dpop: key.proof(method, path.split("?")[0]!, token, origin),
          ...(token && { authorization: `DPoP ${token}` }),
          ...(form && { "content-type": "application/x-www-form-urlencoded" }),
        },
        ...(body && { body }),
        ...(form && { body: new URLSearchParams({ ...form }).toString() }),
      });
    };

    /** Trades the cloud's one-time credential for a session on the machine. */
    const redeem = async (
      credential: string,
      scope?: string,
      client: Readonly<Record<string, string>> = {},
    ) =>
      request("POST", "/oauth/token", {
        form: {
          grant_type: AuthTokenExchangeGrantType,
          subject_token: credential,
          subject_token_type: AuthEnvironmentBootstrapTokenType,
          requested_token_type: AuthAccessTokenType,
          ...(scope && { scope }),
          ...client,
        },
      });

    const getTicket = async (token: string, use: "rpc" | "media") => {
      const issued = await request("POST", ticketPath(use), { token });
      if (issued.status !== 200) throw new Error(`No ticket: ${issued.status} ${issued.text}`);
      return (issued.json as { ticket: string }).ticket;
    };
    const openRpc = async (token: string) => {
      const ticket = await getTicket(token, "rpc");
      return connectRpc(() =>
        cloud.openSocket(host, socketPath(ticket, key.proof("GET", "/ws", ticket, origin))),
      );
    };
    /** The socket that dictation streams its audio over. */
    const openVoice = async (token: string) => {
      const wsTicket = await getTicket(token, "media");
      const dpop = key.proof("GET", SPEECH_STREAM_PATH, wsTicket, origin);
      const query = new URLSearchParams({ wsTicket, dpop });
      return cloud.openSocket(host, `${SPEECH_STREAM_PATH}?${query}`);
    };
    return { request, redeem, openRpc, openVoice };
  };
  return { key, dial };
};
export type Browser = ReturnType<typeof makeBrowser>;
