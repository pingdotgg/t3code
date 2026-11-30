import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createSharedWorkerTransport,
  formatSharedWorkerConnectionKey,
} from "./sharedWorkerTransport";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sharedWorkerTransport", () => {
  it("keys connections deterministically by relayIssuer, accountId, environmentId, authGeneration", () => {
    const k1 = formatSharedWorkerConnectionKey({
      relayIssuer: "https://relay.example.com/",
      accountId: "usr_1",
      environmentId: "env_1",
      authGeneration: 1,
    });
    const k2 = formatSharedWorkerConnectionKey({
      relayIssuer: "https://relay.example.com",
      accountId: "usr_1",
      environmentId: "env_1",
      authGeneration: 1,
    });
    const k3 = formatSharedWorkerConnectionKey({
      relayIssuer: "https://relay.example.com",
      accountId: "usr_1",
      environmentId: "env_1",
      authGeneration: 2,
    });

    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
  });

  it("uses SharedWorker when available and isolates by key name", () => {
    const listeners = new Set<(event: MessageEvent) => void>();
    const port = {
      start: vi.fn(),
      close: vi.fn(),
      postMessage: vi.fn(),
      addEventListener: vi.fn((event: string, fn: (event: MessageEvent) => void) => {
        if (event === "message") listeners.add(fn);
      }),
      removeEventListener: vi.fn((event: string, fn: (event: MessageEvent) => void) => {
        if (event === "message") listeners.delete(fn);
      }),
    };
    const SharedWorkerMock = vi.fn(function SharedWorkerCtor() {
      return { port };
    });
    vi.stubGlobal("SharedWorker", SharedWorkerMock);

    const directFallback = vi.fn();
    const transport = createSharedWorkerTransport({
      key: {
        relayIssuer: "https://relay.example.com",
        accountId: "usr_1",
        environmentId: "env_1",
        authGeneration: 3,
      },
      workerUrl: "/worker.js",
      createDirectTransport: directFallback,
    });

    expect(transport.mode).toBe("shared-worker");
    expect(directFallback).not.toHaveBeenCalled();
    expect(port.start).toHaveBeenCalledTimes(1);

    const received: unknown[] = [];
    const unsubscribe = transport.subscribe((msg) => received.push(msg));
    transport.send({ hello: "world" });
    expect(port.postMessage).toHaveBeenCalledWith({ hello: "world" });

    for (const fn of listeners) {
      fn({ origin: "", data: { pong: true } } as MessageEvent);
    }
    expect(received).toEqual([{ pong: true }]);

    unsubscribe();
    transport.close();
    expect(port.close).toHaveBeenCalledTimes(1);
  });

  it("falls back to direct per-tab transport when SharedWorker is unavailable", () => {
    vi.stubGlobal("SharedWorker", undefined);
    const directSend = vi.fn();
    const directClose = vi.fn();
    const transport = createSharedWorkerTransport({
      key: {
        relayIssuer: "https://relay.example.com",
        accountId: "usr_1",
        environmentId: "env_1",
        authGeneration: 1,
      },
      workerUrl: "/worker.js",
      createDirectTransport: () => ({
        send: directSend,
        subscribe: () => () => {},
        close: directClose,
      }),
    });

    expect(transport.mode).toBe("direct");
    transport.send({ ping: 1 });
    expect(directSend).toHaveBeenCalledWith({ ping: 1 });
    transport.close();
    expect(directClose).toHaveBeenCalledTimes(1);
  });
});
