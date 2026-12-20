import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length() {
    return this.values.size;
  }
  clear() {
    this.values.clear();
  }
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  key(index: number) {
    return [...this.values.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
  setItem(key: string, value: string) {
    this.values.set(key, String(value));
  }
}

// Each Play gets empty browser storage of its own, removed when the Play ends.
export const layerStorage = Layer.effectDiscard(
  Effect.acquireRelease(
    Effect.sync(() => {
      const saved = (["localStorage", "sessionStorage"] as const).map(
        (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
      );
      for (const [name] of saved) {
        Object.defineProperty(globalThis, name, {
          value: new MemoryStorage(),
          configurable: true,
          writable: true,
        });
      }
      return saved;
    }),
    (saved) =>
      Effect.sync(() => {
        for (const [name, descriptor] of saved) {
          if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
          else Object.defineProperty(globalThis, name, descriptor);
        }
      }),
  ),
);

type XhrListener = () => void;

/**
 * `XMLHttpRequest` over `fetch`, for the uploads a test host has no XHR for. It answers `load`,
 * `error`, and upload `progress` once the body is sent.
 */
const fakeXmlHttpRequest = (fetch: typeof globalThis.fetch) =>
  class FakeXMLHttpRequest {
    status = 0;
    timeout = 0;
    private method = "GET";
    private url = "";
    private readonly headers: Record<string, string> = {};
    private readonly listeners = new Map<string, Array<XhrListener>>();
    private readonly uploadListeners = new Map<string, Array<(event: ProgressEvent) => void>>();
    private readonly controller = new AbortController();
    readonly upload = {
      addEventListener: (type: string, listener: (event: ProgressEvent) => void) => {
        this.uploadListeners.set(type, [...(this.uploadListeners.get(type) ?? []), listener]);
      },
    };
    open(method: string, url: string) {
      this.method = method;
      this.url = url;
    }
    setRequestHeader(name: string, value: string) {
      this.headers[name] = value;
    }
    addEventListener(type: string, listener: XhrListener) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }
    abort() {
      this.controller.abort();
    }
    send(body: Blob | null) {
      const emit = (type: string) => {
        for (const listener of this.listeners.get(type) ?? []) listener();
      };
      fetch(this.url, {
        method: this.method,
        // A browser sets the length of the body it sends.
        headers: { ...this.headers, "content-length": String(body?.size ?? 0) },
        body,
        signal: this.controller.signal,
      }).then(
        (response) => {
          const total = body?.size ?? 0;
          for (const listener of this.uploadListeners.get("progress") ?? []) {
            listener({ lengthComputable: true, loaded: total, total } as ProgressEvent);
          }
          this.status = response.status;
          emit("load");
        },
        () => emit(this.controller.signal.aborted ? "abort" : "error"),
      );
    }
  };

/** Installs an `XMLHttpRequest` that sends through `fetch` while the layer is in scope. */
export const layerXmlHttpRequest = (fetch: typeof globalThis.fetch) =>
  Layer.effectDiscard(
    Effect.acquireRelease(
      Effect.sync(() => {
        const saved = Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest");
        Object.defineProperty(globalThis, "XMLHttpRequest", {
          value: fakeXmlHttpRequest(fetch),
          configurable: true,
          writable: true,
        });
        return saved;
      }),
      (saved) =>
        Effect.sync(() => {
          if (saved === undefined) Reflect.deleteProperty(globalThis, "XMLHttpRequest");
          else Object.defineProperty(globalThis, "XMLHttpRequest", saved);
        }),
    ),
  );
