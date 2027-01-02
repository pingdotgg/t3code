// oxlint-disable effecttsgo/global-fetch -- this package has no Effect runtime.
// oxlint-disable effecttsgo/node-builtin-import -- the forwarder is tested against real HTTP servers and sockets.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";

import { expect, it, vi } from "vite-plus/test";

import { forwardIroh, hostIroh, T3_IROH_ALPN } from "./index.ts";

const body = NodeCrypto.randomBytes(2 * 1024 * 1024);

function* endless() {
  for (;;) yield body;
}

async function setup(stack: AsyncDisposableStack) {
  const aborted = Promise.withResolvers<void>();
  const server = NodeHttp.createServer((request, response) => {
    if (request.url === "/echo") request.pipe(response);
    else if (request.url === "/endless") {
      response.once("close", () => aborted.resolve());
      NodeStream.Readable.from(endless()).pipe(response);
    } else response.end("ok");
  });
  server.on("upgrade", (_request, socket: NodeNet.Socket) => {
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\n\r\n");
    socket.pipe(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stack.defer(() => {
    server.closeAllConnections();
    server.close();
  });

  const { port } = server.address() as NodeNet.AddressInfo;
  return { forward: await forwardTo(stack, port), aborted: aborted.promise };
}

async function forwardTo(stack: AsyncDisposableStack, port: number) {
  const host = await hostIroh({ offline: true, target: { host: "127.0.0.1", port } });
  stack.defer(() => host.close());
  const { endpointId, directAddresses = [] } = host.address();
  const forward = await forwardIroh({
    offline: true,
    remote: {
      endpointId,
      directAddresses: directAddresses.map((address) => address.replace("0.0.0.0", "127.0.0.1")),
    },
  });
  stack.defer(() => forward.close());
  return forward;
}

it("carries parallel requests and large bodies in both directions", async () => {
  await using stack = new AsyncDisposableStack();
  const { forward } = await setup(stack);
  const origin = `http://127.0.0.1:${forward.port}`;

  const small = await Promise.all(
    Array.from({ length: 20 }, async () => (await fetch(origin)).text()),
  );
  expect(new Set(small)).toEqual(new Set(["ok"]));
  const echoed = await fetch(`${origin}/echo`, { method: "POST", body });
  expect(Buffer.from(await echoed.arrayBuffer()).equals(body)).toBe(true);
  expect(forward.path()?.kind).toBe("direct");
});

it("keeps an upgraded connection open both ways and passes on its close", async () => {
  await using stack = new AsyncDisposableStack();
  const { forward } = await setup(stack);

  const socket = NodeNet.connect(forward.port, "127.0.0.1");
  socket.write("GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n");
  let received = "";
  socket.setEncoding("utf8");
  for await (const chunk of socket) {
    received += chunk;
    if (received.endsWith("\r\n\r\n")) socket.write("ping");
    if (received.endsWith("ping")) socket.end();
  }
  expect(received).toMatch(/^HTTP\/1\.1 101 .*\r\n\r\nping$/s);
});

it("stops the host's response when the client leaves mid-download", async () => {
  await using stack = new AsyncDisposableStack();
  const { forward, aborted } = await setup(stack);

  const socket = NodeNet.connect(forward.port, "127.0.0.1");
  socket.write("GET /endless HTTP/1.1\r\nHost: x\r\n\r\n");
  await new Promise((resolve) => socket.once("data", resolve));
  socket.pause();
  socket.destroy();
  await aborted;
});

it("delivers an answer the server gives before the upload ends", async () => {
  await using stack = new AsyncDisposableStack();
  const server = NodeNet.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => socket.end(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stack.defer(() => void server.close());
  const { port } = server.address() as NodeNet.AddressInfo;
  const forward = await forwardTo(stack, port);

  const socket = NodeNet.connect(forward.port, "127.0.0.1");
  const upload = NodeStream.Readable.from(endless());
  upload.pipe(socket);
  let received = 0;
  for await (const chunk of socket) received += (chunk as Buffer).length;
  upload.destroy();
  expect(received).toBe(body.length);
});

/** Dials the host without the forwarder, as a stranger's own client would. */
async function peerOf(stack: AsyncDisposableStack, server: NodeNet.Server) {
  const { port } = server.address() as NodeNet.AddressInfo;
  const host = await hostIroh({ offline: true, target: { host: "127.0.0.1", port } });
  stack.defer(() => host.close());
  const { endpointId, directAddresses = [] } = host.address();

  const iroh = await import("@number0/iroh");
  const builder = iroh.Endpoint.builder();
  iroh.presetMinimal(builder);
  const peer = await builder.bind();
  stack.defer(() => peer.close());
  const address = new iroh.EndpointAddr(
    iroh.EndpointId.fromString(endpointId),
    undefined,
    directAddresses.map((value) => value.replace("0.0.0.0", "127.0.0.1")),
  );
  return () => peer.connect(address, T3_IROH_ALPN);
}

it("bounds what a peer can open before signing in", async () => {
  await using stack = new AsyncDisposableStack();
  let open = 0;
  const full = Promise.withResolvers<void>();
  const server = NodeNet.createServer((socket) => {
    open += 1;
    if (open >= 256) full.resolve();
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stack.defer(() => void server.close());
  const connect = await peerOf(stack, server);
  const openStreams = async () => {
    const connection = await connect();
    const streams = [];
    for (let count = 0; count < 64; count++) {
      const stream = await connection.openBi();
      await stream.send.writeAll(new Uint8Array([71]));
      streams.push(stream);
    }
    return streams;
  };
  const held = [];
  for (let index = 0; index < 4; index++) held.push(...(await openStreams()));
  // Connections are served side by side, so only streams opened after the host is full must fail.
  await full.promise;
  const answers = (await openStreams()).map((stream) => stream.recv.read(1).catch(() => "refused"));
  expect(new Set(await Promise.all(answers))).toEqual(new Set(["refused"]));
  expect(held).toHaveLength(256);
  expect(open).toBe(256);
});

it("frees a slot once the server hangs up, but bounds the sides a peer never closes", async () => {
  await using stack = new AsyncDisposableStack();
  const server = NodeNet.createServer((socket) => {
    socket.on("error", () => {});
    socket.end("x");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stack.defer(() => void server.close());
  const connect = await peerOf(stack, server);

  const held = [];
  let answered = 0;
  // 600 in total. The host serves 256 at once, and keeps 512 that the peer has not closed.
  for (let index = 0; index < 10; index++) {
    const connection = await connect();
    for (let count = 0; count < 60; count++) {
      const stream = await connection.openBi();
      await stream.send.writeAll(new Uint8Array([71])).catch(() => {});
      const answer = await stream.recv.read(1).catch(() => null);
      if (answer !== null && Buffer.from(answer).toString() === "x") answered += 1;
      held.push(stream);
    }
  }
  expect(held).toHaveLength(600);
  // A side that happens to finish gives its place back, so a few more than 512 can be served.
  expect(answered).toBeGreaterThanOrEqual(512);
  expect(answered).toBeLessThan(600);
});

it("drops a peer that stays idle, but not one with a request open", async () => {
  await using stack = new AsyncDisposableStack();
  const accepted = Promise.withResolvers<NodeNet.Socket>();
  const server = NodeNet.createServer((socket) => {
    socket.on("error", () => {});
    accepted.resolve(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stack.defer(() => void server.close());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  stack.defer(() => void vi.useRealTimers());
  const connection = await (await peerOf(stack, server))();
  const stream = await connection.openBi();
  await stream.send.writeAll(new Uint8Array([71]));
  const socket = await accepted.promise;

  await vi.advanceTimersByTimeAsync(10 * 60_000);
  socket.write("x");
  expect(Buffer.from(await stream.recv.read(1)).toString()).toBe("x");

  socket.end();
  await vi.waitUntil(() => vi.getTimerCount() === 1);
  await vi.advanceTimersByTimeAsync(60_000);
  await connection.closed();
});
