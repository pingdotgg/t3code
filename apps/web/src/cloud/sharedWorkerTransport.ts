import { isSameOrigin } from "@t3tools/shared/originValidation";

export interface SharedWorkerConnectionKey {
  readonly relayIssuer: string;
  readonly accountId: string;
  readonly environmentId: string;
  readonly authGeneration: number;
}

export interface SharedWorkerTransportChannel<TOutgoing = unknown, TIncoming = unknown> {
  readonly mode: "shared-worker" | "direct";
  readonly connectionKey: string;
  readonly send: (message: TOutgoing) => void;
  readonly subscribe: (listener: (message: TIncoming) => void) => () => void;
  readonly close: () => void;
}

export function formatSharedWorkerConnectionKey(key: SharedWorkerConnectionKey): string {
  return [
    encodeURIComponent(key.relayIssuer.replace(/\/+$/u, "")),
    encodeURIComponent(key.accountId),
    encodeURIComponent(key.environmentId),
    String(key.authGeneration),
  ].join("|");
}

function isSharedWorkerAvailable(): boolean {
  return typeof globalThis.SharedWorker === "function";
}

/**
 * Connects over a per-session `SharedWorker` keyed by `(relayIssuer, accountId, environmentId,
 * authGeneration)` and automatically falls back to a direct per-tab transport when `SharedWorker`
 * is unsupported or blocked.
 */
export function createSharedWorkerTransport<TOutgoing = unknown, TIncoming = unknown>(input: {
  readonly key: SharedWorkerConnectionKey;
  readonly workerUrl: string | URL;
  readonly createDirectTransport: () => Omit<
    SharedWorkerTransportChannel<TOutgoing, TIncoming>,
    "mode" | "connectionKey"
  >;
}): SharedWorkerTransportChannel<TOutgoing, TIncoming> {
  const connectionKey = formatSharedWorkerConnectionKey(input.key);

  if (isSharedWorkerAvailable()) {
    try {
      const worker = new globalThis.SharedWorker(input.workerUrl, {
        name: `t3code:${connectionKey}`,
        type: "module",
      });
      const port = worker.port;
      const listeners = new Set<(message: TIncoming) => void>();
      const expectedOrigin = typeof window !== "undefined" ? window.location.origin : null;

      const handleMessage = (event: MessageEvent<TIncoming>) => {
        if (event.origin && expectedOrigin && !isSameOrigin(event, expectedOrigin)) {
          return;
        }
        for (const listener of listeners) {
          listener(event.data);
        }
      };

      port.addEventListener("message", handleMessage);
      port.start();

      return {
        mode: "shared-worker",
        connectionKey,
        send: (message) => {
          port.postMessage(message);
        },
        subscribe: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        close: () => {
          listeners.clear();
          port.removeEventListener("message", handleMessage);
          port.close();
        },
      };
    } catch {
      // Fall back to a direct per-tab connection when SharedWorker construction is disallowed.
    }
  }

  const direct = input.createDirectTransport();
  return {
    mode: "direct",
    connectionKey,
    send: direct.send,
    subscribe: direct.subscribe,
    close: direct.close,
  };
}
