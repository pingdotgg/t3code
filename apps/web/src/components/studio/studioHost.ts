/**
 * The Hub side of the relay in every Studio app page (`apps/server/src/studio/studioRelay.ts`).
 * Messages arrive with origin "null"; they are trusted only when they come from this frame and
 * carry the nonce from its URL fragment, which a page navigated into the frame cannot know.
 */

export interface StudioSaveFile {
  readonly name: string;
  readonly bytes: ArrayBuffer;
  /** Present when the app waits for `saved` before it clears its unsaved state. */
  readonly id?: string | number;
  /** Save As: the document is that file from now on. */
  readonly saveAs: boolean;
  /** Save a Copy or Export: a separate file; the document keeps its own. */
  readonly export: boolean;
}

export interface StudioHostEvents {
  /** A page with the relay started in the frame: everything said before it is stale. */
  readonly hello?: () => void;
  /** The app took the host bridge and can open and save documents. */
  readonly ready?: (info: { readonly appVersion: string | null }) => void;
  readonly save?: (file: StudioSaveFile) => void;
  readonly dirty?: (dirty: boolean) => void;
  readonly failed?: (error: string, id: string | number | undefined) => void;
  /** The app says a file belongs to another app. */
  readonly handoff?: (file: { readonly name: string; readonly bytes: ArrayBuffer }) => void;
  /** Whether the app's page API (agent control) answered within its start-up window. */
  readonly api?: (available: boolean) => void;
  /** FigCraft's company fork accepted a sign-in. */
  readonly signedIn?: (host: string) => void;
}

/** Where the app's `localStorage` lives on the Hub side; the relay fetches it after hello. */
export interface StudioHostStorage {
  read: () => Record<string, string>;
  write: (items: unknown) => boolean;
}

export interface StudioHostConnection {
  open: (name: string, bytes: ArrayBuffer) => void;
  saved: (id: string | number) => void;
  signIn: (server: string, token: string) => void;
  /** Calls a method of the app's page API; rejects with the app's error or on timeout. */
  request: (method: string, params?: unknown, timeoutMs?: number) => Promise<unknown>;
  dispose: () => void;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

type RelayMessage = {
  readonly type: string;
  readonly detail?: Record<string, unknown>;
  readonly id?: number;
  readonly ok?: boolean;
  readonly result?: unknown;
  readonly error?: string;
  readonly nonce?: unknown;
};

const isRelayMessage = (value: unknown): value is RelayMessage =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { type?: unknown }).type === "string" &&
  (value as { type: string }).type.startsWith("studio:");

/** A fresh secret for one frame, sent to its relay as `#studio-nonce=` in the frame URL. */
export function createStudioFrameNonce(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function connectStudioHost(input: {
  readonly frame: HTMLIFrameElement;
  readonly events: StudioHostEvents;
  /** The nonce in the frame's URL; messages without it are ignored. */
  readonly nonce: string;
  /** The window that hears the frame: the panel's own window, which may be a pop-out. */
  readonly view?: Window;
  readonly storage?: StudioHostStorage;
}): StudioHostConnection {
  const view = input.view ?? window;
  const pending = new Map<
    number,
    {
      readonly resolve: (value: unknown) => void;
      readonly reject: (error: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();
  let nextId = 0;

  // The sandboxed page's origin is opaque, so "*" is the only target that reaches it; the frame
  // reference is what keeps a message from going anywhere else.
  const post = (message: unknown, transfer: Transferable[] = []) =>
    input.frame.contentWindow?.postMessage(message, "*", transfer);

  const onMessage = (event: MessageEvent) => {
    if (event.source !== input.frame.contentWindow || !isRelayMessage(event.data)) return;
    const message = event.data;
    if (message.nonce !== input.nonce) return;
    const detail = message.detail ?? {};
    switch (message.type) {
      case "studio:hello":
        // Before the app starts: the page waits for these items, then has them as localStorage.
        if (input.storage)
          post({ type: "studio:storage", detail: { items: input.storage.read() } });
        input.events.hello?.();
        return;
      case "studio:storage-set":
        input.storage?.write(detail.items);
        return;
      case "studio:ready":
        // Ask for exports and hand-offs as files rather than downloads; resent on every ready.
        post({ type: "studio:host", detail: { version: "1", export: true, handoff: true } });
        input.events.ready?.({
          appVersion: typeof detail.appVersion === "string" ? detail.appVersion : null,
        });
        return;
      case "studio:save":
        if (typeof detail.name !== "string" || !(detail.bytes instanceof ArrayBuffer)) return;
        input.events.save?.({
          name: detail.name,
          bytes: detail.bytes,
          ...(typeof detail.id === "string" || typeof detail.id === "number"
            ? { id: detail.id }
            : {}),
          saveAs: detail.saveAs === true,
          export: detail.export === true,
        });
        return;
      case "studio:dirty":
        input.events.dirty?.(detail.dirty === true);
        return;
      case "studio:failed":
        input.events.failed?.(
          typeof detail.error === "string" ? detail.error : "The app reported a failure.",
          typeof detail.id === "string" || typeof detail.id === "number" ? detail.id : undefined,
        );
        return;
      case "studio:handoff":
        if (typeof detail.name === "string" && detail.bytes instanceof ArrayBuffer)
          input.events.handoff?.({ name: detail.name, bytes: detail.bytes });
        return;
      case "studio:api":
        input.events.api?.(detail.available === true);
        return;
      case "studio:signed-in":
        input.events.signedIn?.(typeof detail.host === "string" ? detail.host : "");
        return;
      case "studio:response": {
        const call = typeof message.id === "number" ? pending.get(message.id) : undefined;
        if (!call) return;
        pending.delete(message.id!);
        clearTimeout(call.timer);
        if (message.ok) call.resolve(message.result);
        else
          call.reject(
            new Error(
              message.error === "unsupported"
                ? "This app version has no command API."
                : (message.error ?? "The app refused the request."),
            ),
          );
        return;
      }
    }
  };
  view.addEventListener("message", onMessage);

  return {
    open: (name, bytes) => post({ type: "studio:open", detail: { name, bytes } }, [bytes]),
    saved: (id) => post({ type: "studio:saved", detail: { id } }),
    signIn: (server, token) => post({ type: "studio:sign-in", detail: { server, token } }),
    request: (method, params = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) =>
      new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`The app did not answer ${method} within ${timeoutMs / 1000} s.`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        post({ type: "studio:request", id, method, params });
      }),
    dispose: () => {
      view.removeEventListener("message", onMessage);
      for (const call of pending.values()) {
        clearTimeout(call.timer);
        call.reject(new Error("Studio closed."));
      }
      pending.clear();
    },
  };
}
