import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as KeyValueStore from "effect/persistence/KeyValueStore";

/** `storage.local`, which holds an extension's data and outlives its worker. */
export interface StorageArea {
  get(keys: string | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | Array<string>): Promise<void>;
  clear(): Promise<void>;
}

const attempt = <A>(method: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new KeyValueStore.KeyValueStoreError({
        method,
        message: `storage.local.${method} failed`,
        cause,
      }),
  });

export const layer = (area: StorageArea) =>
  Layer.succeed(KeyValueStore.KeyValueStore)(
    KeyValueStore.makeStringOnly({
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
    }),
  );
