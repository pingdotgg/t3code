import type { TunnelFrame } from "./browserProtocol.ts";
import type { openEnvironmentPeer } from "./environmentPeer.ts";

export { openEnvironmentPeer } from "./environmentPeer.ts";

export function openDesktopStream(peer: Awaited<ReturnType<typeof openEnvironmentPeer>>) {
  const lifetime = new AbortController();
  let wirePromise: Promise<Awaited<ReturnType<typeof peer.openFrameStream>>> | undefined;
  let openedWire: Awaited<ReturnType<typeof peer.openFrameStream>> | undefined;
  let closed = false;

  const ensureWire = () => {
    if (closed || lifetime.signal.aborted) {
      return Promise.reject(
        lifetime.signal.reason instanceof Error
          ? lifetime.signal.reason
          : new Error("Desktop stream closed"),
      );
    }
    wirePromise ??= peer.openFrameStream(lifetime.signal).then((wire) => {
      openedWire = wire;
      if (closed) {
        wire.abort(new Error("Desktop stream closed"));
      }
      return wire;
    });
    return wirePromise;
  };

  function dispose(error = new Error("Desktop stream closed")) {
    if (closed) return;
    closed = true;
    lifetime.abort(error);
    openedWire?.abort(error);
  }

  return {
    async read(): Promise<TunnelFrame | null> {
      try {
        const wire = await ensureWire();
        const message = await wire.read();
        return { type: message.type, data: message.data };
      } catch {
        return null;
      }
    },
    async write(message: TunnelFrame): Promise<void> {
      const wire = await ensureWire();
      await wire.write(message.type, message.data);
    },
    dispose,
  };
}
