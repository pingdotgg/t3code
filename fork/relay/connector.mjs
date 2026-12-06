import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";
import { WebSocket } from "ws";
import * as e2ee from "@getpaseo/relay/e2ee";
import { attach, Budget, CHUNK, WINDOW } from "./flow.mjs";
export const crypto = e2ee;
const loopback = "127.0.0.1";
const defaultStreams = 16;
const reservePerStream = 2 * WINDOW;
const maxAggregateBytes = 16 * 1024 * 1024;
const maximumStreams = maxAggregateBytes / reservePerStream;
const maxTracked = 256;
const deadline = 8000;
const isId = (value) => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const validPort = (port, min = 1) => Number.isInteger(port) && port >= min && port <= 65535;
const isAdmissionToken = (token) => typeof token === "string" && /^[a-fA-F0-9]{64}$/.test(token);

function settings(
  { relayUrl, serverId, token, maxStreams = defaultStreams, testLoopback = false },
  event,
) {
  if (!Number.isInteger(maxStreams) || maxStreams < 1 || maxStreams > maximumStreams) {
    throw Error("maxStreams must be an integer from 1 to " + maximumStreams);
  }
  const budget = new Budget(maxStreams, maxStreams * reservePerStream);
  const url = new URL(relayUrl);
  const localRelay = testLoopback && url.protocol === "ws:" && url.hostname === loopback;
  if (
    (url.protocol !== "wss:" && !localRelay) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !["/", "/ws"].includes(url.pathname) ||
    !isId(serverId) ||
    !isAdmissionToken(token)
  ) {
    throw Error("Invalid relay configuration");
  }
  url.pathname = "/ws";
  return {
    token: Buffer.from(token),
    budget,
    ws(role, connectionId, maxPayload = CHUNK * 2) {
      const address = new URL(url);
      address.search = new URLSearchParams({ v: "2", serverId, role });
      if (connectionId) address.searchParams.set("connectionId", connectionId);
      return new WebSocket(address, {
        handshakeTimeout: deadline,
        maxPayload,
        perMessageDeflate: false,
        followRedirects: false,
      });
    },
    event,
  };
}

function stream(config, flow, side, credentials, connectionId) {
  let socket;
  let negotiationFrames = 0;
  let negotiated = false;
  const earlyMessages = [];
  const channelReady = Promise.withResolvers();
  channelReady.promise.catch(() => {});
  const transport = {
    send(data) {
      return new Promise((resolve, reject) =>
        socket.send(data, (error) => (error ? reject(error) : resolve())),
      );
    },
    close(code, reason) {
      socket.close(code, reason);
    },
  };
  function close() {
    if (!socket || socket.readyState === WebSocket.CLOSED) return;
    if (socket.readyState !== WebSocket.CLOSING) {
      if (socket.readyState === WebSocket.OPEN) socket.close(4000, "stream closed");
      else socket.terminate();
    }
    const timer = setTimeout(() => socket.terminate(), 500).unref();
    socket.once("close", () => clearTimeout(timer));
  }

  void flow.closed.then((reason) => {
    channelReady.reject(Error(reason));
    close();
    config.event("stream-closed", { reason });
  });
  void flow.ready.then(
    () => config.event("stream-ready"),
    () => {},
  );
  try {
    socket = config.ws(side === "host" ? "server" : "client", connectionId);
  } catch {
    flow.close("relay setup failed");
    return;
  }
  socket.on("message", (data, binary) => {
    if (!negotiated && (++negotiationFrames > 8 || data.length > 2048)) {
      flow.close("handshake frame cap");
      return;
    }
    transport.onmessage?.({
      data: binary
        ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
        : data.toString(),
      isBinary: binary,
    });
  });
  socket.on("error", (error) => {
    transport.onerror?.(error);
    flow.close("relay error");
  });
  socket.once("close", (code, reason) => {
    transport.onclose?.(code, reason.toString());
    flow.close("relay closed");
  });
  socket.once(
    "open",
    () =>
      void (async () => {
        const events = {
          onopen: channelReady.resolve,
          onmessage(data) {
            if (negotiated) return flow.message(data);
            if (earlyMessages.length) flow.close("early application frame cap");
            else earlyMessages.push(data);
          },
          onerror: channelReady.reject,
        };
        try {
          const secure = await (side === "host"
            ? crypto.openDaemonSecureChannel(transport, {
                daemonKeyPair: credentials,
                minimumMode: "protected",
                events,
              })
            : crypto.openClientSecureChannel(transport, {
                daemonPublicKeyB64: credentials,
                minimumMode: "protected",
                events,
              }));
          await channelReady.promise;
          flow.start(secure);
          negotiated = true;
          for (const data of earlyMessages) await flow.message(data);
        } catch {
          flow.close("protected handshake failed");
        }
      })(),
  );
  return socket;
}

function dialOrigin(port, signal) {
  return new Promise((resolve, reject) => {
    const socket = NodeNet.connect({ host: loopback, port, signal, allowHalfOpen: true });
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

export function startHost(options, event = () => {}) {
  const { originPort, originHost } = options;
  if (!validPort(originPort) || (originHost !== undefined && originHost !== loopback)) {
    throw Error("Origin must be a fixed TCP port on 127.0.0.1");
  }
  const config = settings(options, event);
  let credentials;
  try {
    credentials = {
      publicKey: crypto.importPublicKey(options.hostKey.publicKey),
      secretKey: crypto.importSecretKey(options.hostKey.secretKey),
    };
  } catch {
    throw Error("Invalid host relay key");
  }
  const { budget } = config;
  const { maxStreams } = budget;
  const stop = new AbortController();
  // Keep a finished ID until the Worker confirms removal. Late syncs cannot replay it.
  const streams = new Map();
  const dataSockets = new Set();
  function discard(id, reason) {
    streams.get(id)?.close(reason);
    streams.delete(id);
  }
  function admit(id) {
    if (streams.has(id)) return;
    if (
      dataSockets.size >= maxStreams ||
      budget.active >= maxStreams ||
      streams.size >= maxTracked
    ) {
      event("stream-cap", { limit: maxStreams });
      return;
    }
    const flow = attach({
      budget,
      token: config.token,
      deadlineMs: deadline,
      connect: (signal) => dialOrigin(originPort, signal),
    });
    streams.set(id, flow);
    flow.closed.then(() => {
      if (streams.get(id) === flow) streams.set(id, null);
    });
    const socket = stream(config, flow, "host", credentials, id);
    if (socket) {
      dataSockets.add(socket);
      socket.once("close", () => dataSockets.delete(socket));
    }
  }

  function controlSession(onSync) {
    return new Promise((resolve, reject) => {
      const socket = config.ws("server", undefined, 64 * 1024);
      let synced = false;
      let syncTimer = setTimeout(() => socket.terminate(), deadline);
      let heartbeat;
      let lastPong = Date.now();
      const terminate = () => socket.terminate();
      stop.signal.addEventListener("abort", terminate, { once: true });
      socket.on("error", () => {
        if (!stop.signal.aborted) event("control-error");
      });
      socket.on("pong", () => {
        lastPong = Date.now();
      });
      socket.once("open", () => {
        lastPong = Date.now();
        heartbeat = setInterval(() => {
          if (Date.now() - lastPong > 45_000) socket.terminate();
          else if (socket.readyState === WebSocket.OPEN) socket.ping();
        }, 15_000);
      });
      socket.once("close", (code, reason) => {
        clearTimeout(syncTimer);
        clearInterval(heartbeat);
        stop.signal.removeEventListener("abort", terminate);
        if (code === 1008 && reason.toString() === "Replaced by new connection") {
          reject(Error("Another host took over this relay ID"));
        } else resolve();
      });
      socket.on("message", (raw, binary) => {
        try {
          if (binary) throw Error();
          const msg = JSON.parse(raw);
          if (
            msg.type === "sync" &&
            Array.isArray(msg.connectionIds) &&
            msg.connectionIds.every(isId)
          ) {
            const present = new Set(msg.connectionIds);
            for (const id of streams.keys())
              if (!present.has(id)) discard(id, "absent from control sync");
            for (const id of present) if (budget.active < maxStreams) admit(id);
            if (!synced) {
              synced = true;
              clearTimeout(syncTimer);
              onSync();
            }
          } else if (synced && isId(msg.connectionId) && msg.type === "connected")
            admit(msg.connectionId);
          else if (synced && isId(msg.connectionId) && msg.type === "disconnected")
            discard(msg.connectionId, "client disconnected");
          else throw Error();
        } catch {
          event("control-invalid-message");
          socket.terminate();
        }
      });
      event("control-connecting");
    });
  }

  const done = (async () => {
    let retry = 250;
    try {
      while (!stop.signal.aborted) {
        await controlSession(() => {
          retry = 250;
          event("control-synced");
        });
        if (stop.signal.aborted) break;
        event("control-disconnected");
        await NodeTimersPromises.setTimeout(retry + (Math.random() * retry) / 4, undefined, {
          signal: stop.signal,
        });
        retry = Math.min(5000, retry * 2);
      }
    } catch (error) {
      if (!stop.signal.aborted) throw error;
    } finally {
      for (const id of streams.keys()) discard(id, "host stopped");
    }
  })();
  return { close: () => stop.abort(), done, active: () => budget.active };
}

export async function startEdge(options, event = () => {}) {
  const { listenPort, hostPublicKey } = options;
  if (!validPort(listenPort, 0)) throw Error("Invalid edge listen port");
  try {
    crypto.importPublicKey(hostPublicKey);
  } catch {
    throw Error("Invalid pinned host relay public key");
  }
  const config = settings(options, event);
  const { budget } = config;
  const { maxStreams } = budget;
  const sockets = new Set();
  const flows = new Set();
  const ingress = NodeNet.createServer(
    { pauseOnConnect: true, allowHalfOpen: true },
    (pendingSocket) => {
      pendingSocket.on("error", () => pendingSocket.destroy());
      if (sockets.size >= maxStreams || budget.active >= maxStreams) {
        event("stream-cap", { limit: maxStreams });
        pendingSocket.destroy();
        return;
      }
      const flow = attach({
        budget,
        token: config.token,
        initiate: true,
        pendingSocket,
        deadlineMs: deadline,
      });
      flows.add(flow);
      void flow.closed.then(() => flows.delete(flow));
      const socket = stream(config, flow, "edge", hostPublicKey);
      if (socket) {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
      }
    },
  );
  const done = Promise.withResolvers();
  done.promise.catch(() => {});
  ingress.on("error", done.reject);
  ingress.once("close", done.resolve);
  const listening = NodeEvents.once(ingress, "listening");
  ingress.listen(listenPort, loopback);
  await listening;
  event("edge-listening", { port: ingress.address().port });
  return {
    port: ingress.address().port,
    active: () => budget.active,
    done: done.promise,
    close() {
      ingress.close();
      for (const flow of flows) flow.close("edge stopped");
    },
  };
}

function privateFile(path) {
  const fd = NodeFS.openSync(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const info = NodeFS.fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077 || info.size > 4096) {
      throw Error("Credential files must be owned by this user and private");
    }
    const bytes = Buffer.alloc(4097);
    let offset = 0;
    while (offset < bytes.length) {
      const count = NodeFS.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) break;
      offset += count;
    }
    if (offset > 4096) throw Error("Credential file exceeds size limit");
    return bytes.toString("utf8", 0, offset).trim();
  } finally {
    NodeFS.closeSync(fd);
  }
}

function readJson(text, field) {
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Error();
    return value;
  } catch {
    throw Error("Invalid " + field + " JSON");
  }
}

async function main() {
  const [role, file] = process.argv.slice(2);
  if (!file || !["keygen", "host", "edge"].includes(role))
    throw Error("Usage: connector.mjs {keygen|host|edge} FILE");
  if (role === "keygen") {
    const pair = crypto.generateKeyPair();
    const publicKey = crypto.exportPublicKey(pair.publicKey);
    NodeFS.writeFileSync(
      file,
      JSON.stringify({ publicKey, secretKey: crypto.exportSecretKey(pair.secretKey) }),
      { flag: "wx", mode: 0o600 },
    );
    process.stdout.write(publicKey + "\n");
    return;
  }
  const opts = readJson(NodeFS.readFileSync(file, "utf8"), "connector config");
  const credentialPath = (value) =>
    NodePath.resolve(NodePath.dirname(NodePath.resolve(file)), value);
  const options = {
    ...opts,
    token: privateFile(credentialPath(opts.tokenFile)),
    testLoopback: false,
  };
  if (role === "host")
    options.hostKey = readJson(privateFile(credentialPath(opts.keyFile)), "host relay key");
  const event = (type, detail = {}) =>
    process.stderr.write(JSON.stringify({ type, ...detail }) + "\n");
  const connector = await (role === "host" ? startHost(options, event) : startEdge(options, event));
  process.once("SIGINT", connector.close);
  process.once("SIGTERM", connector.close);
  try {
    await connector.done;
  } finally {
    connector.close();
    process.off("SIGINT", connector.close);
    process.off("SIGTERM", connector.close);
  }
}

if (
  process.argv[1] &&
  NodeFS.realpathSync(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    process.stderr.write("Connector failed: " + error.message + "\n");
    process.exitCode = 1;
  });
}
