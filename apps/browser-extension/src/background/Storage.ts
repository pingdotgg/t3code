import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as KeyValueStore from "effect/persistence/KeyValueStore";

/** One of an extension's storage areas. Both outlive its worker. */
export interface StorageArea {
  get(keys: string | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | Array<string>): Promise<void>;
  clear(): Promise<void>;
}

const make = (name: string, area: StorageArea) => {
  const attempt = <A>(method: string, run: () => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) =>
        new KeyValueStore.KeyValueStoreError({
          method,
          message: `${name}.${method} failed`,
          cause,
        }),
    });
  return KeyValueStore.makeStringOnly({
    get: (key) =>
      attempt("get", () => area.get(key)).pipe(
        Effect.map((items) => {
          const value = items[key];
          return typeof value === "string" ? value : undefined;
        }),
      ),
    set: (key, value) => attempt("set", () => area.set({ [key]: value })),
    remove: (key) => attempt("remove", () => area.remove(key)),
    clear: attempt("clear", () => area.clear()),
    size: attempt("size", () => area.get(null)).pipe(
      Effect.map((items) => Object.keys(items).length),
    ),
    keys: attempt("keys", () => area.get(null)).pipe(Effect.map(Object.keys)),
  });
};

/** `storage.local`, which lasts until the extension is removed. */
export const layer = (area: StorageArea) =>
  Layer.succeed(KeyValueStore.KeyValueStore)(make("storage.local", area));

/**
 * What must not outlive the browser's run: the browser hands a closed tab's id to another
 * tab after a restart, so a remembered id would name a tab of the user's own.
 */
export class SessionStore extends Context.Service<SessionStore, KeyValueStore.KeyValueStore>()(
  "@t3tools/browser-extension/background/Storage/SessionStore",
) {}

/** `storage.session`, which the browser empties when it quits. */
export const layerSession = (area: StorageArea) =>
  Layer.succeed(SessionStore)(make("storage.session", area));

/** Lasts as long as the worker does. */
export const layerSessionMemory = Layer.effect(
  SessionStore,
  Effect.service(KeyValueStore.KeyValueStore),
).pipe(Layer.provide(KeyValueStore.layerMemory));
