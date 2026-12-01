import { expect, it, vi } from "vite-plus/test";

it("times out while waiting for service worker control and retries on the next connection", async () => {
  vi.useFakeTimers();
  vi.resetModules();
  const worker = Object.assign(new EventTarget(), {
    register: vi.fn().mockResolvedValue(undefined),
    ready: Promise.resolve(),
    controller: null as { postMessage: (message: unknown, ports: MessagePort[]) => void } | null,
  });
  vi.stubGlobal("navigator", { userAgent: "", platform: "", serviceWorker: worker });
  try {
    const { openWebPeer } = await import("./browserTunnel");
    const input = { peerId: "peer", direct: [], relays: [] };
    const open = vi.fn().mockRejectedValue(new Error("Reached peer dial"));
    const first = expect(openWebPeer(input, open)).rejects.toThrow("did not become ready");
    await vi.advanceTimersByTimeAsync(10_000);
    await first;
    expect(open).not.toHaveBeenCalled();

    worker.controller = {
      postMessage(_message, [port]) {
        if (!port) throw new Error("Missing reply port");
        port.postMessage("client-1");
        port.close();
      },
    };
    worker.dispatchEvent(new Event("controllerchange"));
    await expect(openWebPeer(input, open)).rejects.toThrow("Reached peer dial");
    expect(worker.register).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
