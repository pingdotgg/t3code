import { translatableMessage } from "@t3tools/client-runtime/errors";
import { AttachmentUploadError } from "@t3tools/client-runtime/state/attachment-uploads";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { msg } from "gt-i18n";

import { readDataUrlBlob } from "../src/lib/mediaContent.ts";
import * as MediaReader from "../src/services/MediaReader.ts";
import * as SystemSpeech from "../src/services/SystemSpeech.ts";
import * as UploadTransport from "../src/services/UploadTransport.ts";

class MemoryStorage implements Storage {
  private readonly values: Map<string, string>;
  /** Reads throw while set, as a browser whose storage is blocked or full does. */
  unreadable = false;
  /** Writes it matches throw QuotaExceededError, as a full browser storage does. */
  refuses: ((key: string) => boolean) | null = null;
  /** The keys the page wrote, in order. */
  readonly written: Array<string> = [];
  constructor(initial: Readonly<Record<string, string>> = {}) {
    this.values = new Map(Object.entries(initial));
  }
  entries(): Readonly<Record<string, string>> {
    return Object.fromEntries(this.values);
  }
  get length() {
    return this.values.size;
  }
  clear() {
    this.values.clear();
  }
  getItem(key: string) {
    if (this.unreadable) throw new Error("The storage could not be read.");
    return this.values.get(key) ?? null;
  }
  key(index: number) {
    return [...this.values.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
  setItem(key: string, value: string) {
    if (this.refuses?.(key)) throw new DOMException("Storage is full", "QuotaExceededError");
    this.written.push(key);
    this.values.set(key, String(value));
  }
}

/** The page a Play renders: its storage, address and the events a browser fires on it. */
class FakeWindow extends EventTarget {
  readonly isSecureContext = false;
  private frame = 0;
  private readonly cancelled = new Set<number>();
  // A Play has no frames to paint, so a frame callback runs once the current work settles.
  requestAnimationFrame(callback: FrameRequestCallback): number {
    const id = ++this.frame;
    queueMicrotask(() => {
      if (!this.cancelled.delete(id)) callback(0);
    });
    return id;
  }
  cancelAnimationFrame(id: number) {
    this.cancelled.add(id);
  }
  /** Where the tabs the page opened went, in order. */
  readonly opened: Array<string> = [];
  /** The sounds the page played, by source, in order. */
  readonly played: Array<string> = [];
  // A new tab follows the one link the page clicks in it, as `openInNewTab` navigates one.
  open() {
    const opened = this.opened;
    const link = { href: "", rel: "", click: () => void opened.push(link.href) };
    return {
      opener: this as unknown,
      document: { createElement: () => link, body: { append: () => undefined } },
    };
  }
  constructor(
    readonly location: URL,
    readonly localStorage: MemoryStorage,
    readonly sessionStorage: MemoryStorage,
  ) {
    super();
  }
}

export interface PageStorage {
  readonly local?: Readonly<Record<string, string>>;
  readonly session?: Readonly<Record<string, string>>;
}

/**
 * The Play's `window`, installed on `globalThis` until the Play ends: the app reads storage
 * synchronously from it everywhere, so it is installed rather than injected. A second Play
 * opening while one holds it fails, so two can never share a page.
 */
export const layerWindow = (href: string, storage: PageStorage = {}) =>
  Layer.effectDiscard(
    Effect.acquireRelease(
      Effect.sync(() => {
        if ("window" in globalThis) {
          throw new Error("Another Play's window is still installed.");
        }
        const page = new FakeWindow(
          new URL(href),
          new MemoryStorage(storage.local),
          new MemoryStorage(storage.session),
        );
        Object.defineProperty(globalThis, "window", {
          value: page,
          configurable: true,
          writable: true,
        });
        // The page's audio element: playing records its source.
        Object.defineProperty(globalThis, "Audio", {
          value: class {
            preload = "";
            currentTime = 0;
            constructor(readonly src: string) {}
            play() {
              page.played.push(this.src);
              return Promise.resolve();
            }
          },
          configurable: true,
          writable: true,
        });
      }),
      () =>
        Effect.sync(() => {
          Reflect.deleteProperty(globalThis, "window");
          Reflect.deleteProperty(globalThis, "Audio");
        }),
    ),
  );

const page = () => {
  const current: unknown = Reflect.get(globalThis, "window");
  if (!(current instanceof FakeWindow)) throw new Error("No Play's window is installed.");
  return current;
};

/** What the Play's page keeps in storage now, for the next visit a reload would make. */
export const storedLocally = Effect.sync((): PageStorage => ({
  local: page().localStorage.entries(),
}));

/** The local storage keys the page wrote, in order. */
export const localStorageWrites = Effect.sync((): ReadonlyArray<string> => [
  ...page().localStorage.written,
]);

/** Local and session storage, for a reload in the same tab, which keeps both. */
export const storedInTab = Effect.sync((): PageStorage => ({
  local: page().localStorage.entries(),
  session: page().sessionStorage.entries(),
}));

/** The sounds the page played, by source, in order. */
export const playedSounds = Effect.sync((): ReadonlyArray<string> => [...page().played]);

/** Where the tabs the page opened went, in order. */
export const openedTabs = Effect.sync((): ReadonlyArray<string> => [...page().opened]);

/** Fires `type` on the page, as the browser does (`pagehide` when the tab closes). */
export const firePageEvent = (type: string) =>
  Effect.sync(() => void page().dispatchEvent(new Event(type)));

/** Another tab writes `key` (or clears site data, with no key): storage changes and `storage` fires. */
export const writeFromAnotherTab = (key: string | null, value: string | null) =>
  Effect.sync(() => {
    const storage = page().localStorage;
    if (key === null) storage.clear();
    else if (value === null) storage.removeItem(key);
    else storage.setItem(key, value);
    page().dispatchEvent(Object.assign(new Event("storage"), { key, newValue: value }));
  });

/** Local storage reads throw while `unreadable`, as a blocked or broken store does. */
export const setStorageUnreadable = (unreadable: boolean) =>
  Effect.sync(() => {
    page().localStorage.unreadable = unreadable;
  });

/** Local storage writes to keys `refuses` matches throw, as a full store does; null takes them again. */
export const setStorageRefuses = (refuses: ((key: string) => boolean) | null) =>
  Effect.sync(() => {
    page().localStorage.refuses = refuses;
  });

/** Uploads through `fetch`, which a Play routes to its fake servers, reporting whole-file progress. */
export const layerUploadTransport = (fetch: typeof globalThis.fetch) =>
  Layer.succeed(
    UploadTransport.UploadTransport,
    UploadTransport.UploadTransport.of({
      post: (url, upload) =>
        Effect.tryPromise({
          try: (signal) =>
            fetch(url, {
              method: "POST",
              headers: {
                "content-type": upload.mimeType,
                "content-length": String(upload.file.size),
              },
              body: upload.file,
              signal,
            }),
          catch: () =>
            new AttachmentUploadError({
              ...translatableMessage(msg("Upload failed")),
              cause: null,
            }),
        }).pipe(
          Effect.flatMap((response) =>
            response.ok
              ? Effect.sync(() => upload.onProgress(1))
              : Effect.fail(
                  new AttachmentUploadError({
                    ...translatableMessage(UploadTransport.uploadRejection(response.status)),
                    cause: null,
                  }),
                ),
          ),
        ),
    }),
  );

/**
 * Media actions read through the Play's servers: inline data decoded as the browser layer does,
 * anything else fetched from the server that serves it. A failed read says so, as a browser's does.
 */
export const layerMediaReader = (fetch: typeof globalThis.fetch) =>
  Layer.succeed(
    MediaReader.MediaReader,
    MediaReader.MediaReader.of({
      read: (src) =>
        /^data:/i.test(src)
          ? Effect.try({ try: () => readDataUrlBlob(src), catch: MediaReader.mediaReadError })
          : Effect.tryPromise({
              try: async () => {
                const response = await fetch(src);
                if (!response.ok) {
                  throw new Error(`The file could not be fetched (HTTP ${response.status}).`);
                }
                return response.blob();
              },
              catch: MediaReader.mediaReadError,
            }),
    }),
  );

/**
 * The browser's system voices: with `"none"`, it has none and refuses as a browser does;
 * otherwise a voice plays until paused or stopped, and finishes only when stopped, so a story
 * sees the player while it reads.
 */
export const layerSystemSpeech = (voices: "none" | "installed" = "installed") =>
  Layer.succeed(
    SystemSpeech.SystemSpeech,
    SystemSpeech.SystemSpeech.of({
      playback: async () => {
        if (voices === "none") throw new Error("System voices are not available in this browser.");
        let finish: () => void = () => {};
        const finished = new Promise<void>((resolve) => {
          finish = resolve;
        });
        return { play: async () => {}, pause: () => {}, stop: () => finish(), finished };
      },
    }),
  );
