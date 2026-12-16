import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as NetAddress from "effect/net/NetAddress";
import * as Socket from "effect/socket/Socket";
import * as SocketServer from "effect/socket/SocketServer";

// Effect RPC between the popup and the service worker, over a `runtime.Port`. A port carries
// whole JSON messages, so each message is one frame of `RpcSerialization.json`.

/** The part of `runtime.Port` both ends use. */
export interface RuntimePort {
  postMessage(message: unknown): void;
  disconnect(): void;
  readonly onMessage: { addListener(listener: (message: unknown) => void): void };
  readonly onDisconnect: { addListener(listener: () => void): void };
}

interface Link {
  readonly port: RuntimePort;
  readonly inbox: Queue.Queue<string, Socket.SocketError>;
  open: boolean;
}

const closed = (code: number) =>
  new Socket.SocketError({ reason: new Socket.SocketCloseError({ code }) });

// Listeners go on in the same turn the port opens, so no message arrives unheard.
const listenTo = (port: RuntimePort): Link => {
  const link: Link = {
    port,
    inbox: Effect.runSync(Queue.unbounded<string, Socket.SocketError>()),
    open: true,
  };
  port.onMessage.addListener((message) => {
    if (typeof message === "string") Queue.offerUnsafe(link.inbox, message);
  });
  port.onDisconnect.addListener(() => {
    link.open = false;
    Queue.failCauseUnsafe(link.inbox, Cause.fail(closed(1001)));
  });
  return link;
};

/** A socket over the link `current` returns, which it may replace once the last one closed. */
const socketOver = (current: () => Link): Socket.Socket => {
  const write = (chunk: Uint8Array | string | Socket.CloseEvent) =>
    Effect.try({
      try: () => {
        if (Socket.isCloseEvent(chunk)) current().port.disconnect();
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a runtime.Port takes only the message
        else if (typeof chunk === "string") current().port.postMessage(chunk);
      },
      catch: (cause) => new Socket.SocketError({ reason: new Socket.SocketWriteError({ cause }) }),
    });

  return Socket.make({
    reader: Effect.acquireRelease(
      Effect.try({
        try: current,
        catch: (cause) =>
          new Socket.SocketError({
            reason: new Socket.SocketOpenError({ kind: "Unknown", cause }),
          }),
      }),
      (link) =>
        Effect.sync(() => {
          if (!link.open) return;
          link.open = false;
          link.port.disconnect();
        }),
    ).pipe(
      Effect.map((link) => ({
        pull: Queue.takeAll(link.inbox),
        upgrade: Socket.SocketUpgradeError.unsupported,
      })),
    ),
    writer: Effect.succeed({
      write,
      writeAll: (chunks) => Effect.forEach(chunks, write, { discard: true }),
    }),
  });
};

/**
 * The popup's socket to the service worker. `connect` runs on first use and again after each
 * disconnect, which is what restarts a worker the browser has stopped.
 */
export const makeSocket = (connect: () => RuntimePort): Socket.Socket => {
  let link: Link | undefined;
  return socketOver(() => {
    if (link?.open !== true) link = listenTo(connect());
    return link;
  });
};

/**
 * Serves each port handed to `accept` as one socket. `accept` is plain and synchronous so a
 * service worker can call it from the `onConnect` listener it registers while it loads.
 */
export const makeServer = () => {
  const links = Effect.runSync(Queue.unbounded<Link>());
  return {
    accept: (port: RuntimePort) => void Queue.offerUnsafe(links, listenTo(port)),
    layer: Layer.succeed(SocketServer.SocketServer)(
      SocketServer.SocketServer.of({
        address: NetAddress.unixPathAddress("runtime.Port"),
        // Untraced: it runs for the worker's whole life.
        run: Effect.fnUntraced(function* <A, E, R>(
          handler: (socket: Socket.Socket) => Effect.Effect<A, E, R>,
        ) {
          while (true) {
            const link = yield* Queue.take(links);
            yield* Effect.forkChild(handler(socketOver(() => link)));
          }
        }),
      }),
    ),
  };
};
