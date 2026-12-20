import { translatableMessage } from "@t3tools/client-runtime/errors";
import { AttachmentUploadError } from "@t3tools/client-runtime/state/attachment-uploads";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { msg } from "gt-i18n";

import * as UploadTransport from "../src/services/UploadTransport.ts";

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

/**
 * Empty browser storage for one Play, on `globalThis` (where the app reads it) until the Play
 * ends. Storage is read synchronously across the app, so it is patched rather than injected; a
 * second Play opening while one holds it fails, so two can never share it.
 */
export const layerStorage = Layer.effectDiscard(
  Effect.acquireRelease(
    Effect.sync(() => {
      if (globalThis.localStorage instanceof MemoryStorage) {
        throw new Error("Another Play's browser storage is still installed.");
      }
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
                    ...translatableMessage(msg`Upload rejected (${{ status: response.status }})`),
                    cause: null,
                  }),
                ),
          ),
        ),
    }),
  );
