import { Command, Component } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Stream from "effect/Stream";
import { Atom } from "effect/reactivity";

type Pure = Schema.Top & { readonly DecodingServices: never; readonly EncodingServices: never };

/**
 * A value kept in the browser's localStorage under one key, decoded through a Schema. Storage
 * may be missing (server, tests), blocked or full: reads then give `None` and writes keep the
 * value in memory only.
 */
export interface StoredValue<A> {
  readonly key: string;
  /** Synchronous read, for pre-mount bootstrap (`main.ts`) and `init` seeds. */
  readonly read: () => Option.Option<A>;
  readonly readOr: (fallback: A) => A;
  /** Synchronous write, for code already inside an `Effect.sync` or a third-party callback. */
  readonly write: (value: A) => void;
  /** The same read as an Effect, for services and Commands. */
  readonly get: Effect.Effect<Option.Option<A>>;
  /** `get`, failing when storage refuses the read instead of reading as empty. */
  readonly tryGet: Effect.Effect<Option.Option<A>, StorageReadError>;
  readonly set: (value: A) => Effect.Effect<void>;
  /** `set`, answering whether storage kept it: false when it is full or refuses the write. */
  readonly trySet: (value: A) => Effect.Effect<boolean>;
  readonly remove: Effect.Effect<void>;
  /** A silent Command that writes `value`, for `update` to return. */
  readonly save: (value: A) => PersistCommand;
  /** A silent Command that removes the key. */
  readonly clear: () => PersistCommand;
}

type Area = "local" | "session";

export class StorageReadError extends Schema.TaggedError<StorageReadError>()("StorageReadError", {
  key: Schema.String,
}) {}

// Off the window when there is one; a test host with no window can put storage on `globalThis`.
const browserStorage = (area: Area): Storage | null => {
  try {
    const scope = typeof window === "undefined" ? globalThis : window;
    return (area === "session" ? scope.sessionStorage : scope.localStorage) ?? null;
  } catch {
    return null;
  }
};

/** Whether this page can read its local storage now; a browser can refuse it for a while. */
export const localStorageReadable = (): boolean => {
  if (typeof window === "undefined") return true;
  try {
    window.localStorage.getItem("");
    return true;
  } catch {
    return false;
  }
};

const readRaw = (key: string, area: Area = "local"): string | null => {
  try {
    return browserStorage(area)?.getItem(key) ?? null;
  } catch {
    return null;
  }
};

const writeRaw = (key: string, value: string | null, area: Area = "local"): boolean => {
  try {
    const storage = browserStorage(area);
    if (value === null) storage?.removeItem(key);
    else storage?.setItem(key, value);
    return true;
  } catch {
    // Quota or private-mode errors leave the value in memory only.
    return false;
  }
};

/** A key's raw text in localStorage, or null; for reading another app's saved state. */
export const readStoredText = (key: string): string | null => readRaw(key);

/** Every key localStorage holds now; none where it is unavailable. */
export const storedKeys = (): ReadonlyArray<string> => {
  try {
    const storage = browserStorage("local");
    if (storage === null) return [];
    return Array.from({ length: storage.length }, (_, index) => storage.key(index) ?? "");
  } catch {
    return [];
  }
};

/** Writes a key's raw text, or removes it for null; answers whether storage took it. */
export const writeStoredText = (key: string, value: string | null): boolean => writeRaw(key, value);

export const PersistStoredValue = Command.make(
  "PersistStoredValue",
  {
    args: {
      key: Schema.String,
      value: Schema.NullOr(Schema.String),
      area: Schema.optional(Schema.Literals(["local", "session"])),
    },
  },
  ({ key, value, area }) =>
    Effect.sync(() => {
      writeRaw(key, value, area);
      return Component.noop;
    }),
);

type PersistCommand = ReturnType<typeof PersistStoredValue.make>;

const make = <S extends Pure>(
  key: string,
  codec: S,
  area: Area = "local",
): StoredValue<S["Type"]> => {
  const decode = Schema.decodeUnknownOption(codec);
  const encode = Schema.encodeOption(codec);
  const encoded = (value: S["Type"]): string | null =>
    Option.match(encode(value), {
      onNone: () => null,
      onSome: (raw) => (typeof raw === "string" ? raw : null),
    });
  const read = (): Option.Option<S["Type"]> => {
    const raw = readRaw(key, area);
    return raw === null ? Option.none() : decode(raw);
  };
  const write = (value: S["Type"]): void => {
    const raw = encoded(value);
    if (raw !== null) writeRaw(key, raw, area);
  };
  const persist = (value: string | null) =>
    PersistStoredValue.make(area === "local" ? { key, value } : { key, value, area });
  return {
    key,
    read,
    readOr: (fallback) => Option.getOrElse(read(), () => fallback),
    write,
    get: Effect.sync(read),
    tryGet: Effect.try({
      try: () => {
        const raw = browserStorage(area)?.getItem(key) ?? null;
        return raw === null ? Option.none() : decode(raw);
      },
      catch: () => new StorageReadError({ key }),
    }),
    set: (value) => Effect.sync(() => write(value)),
    trySet: (value) =>
      Effect.sync(() => {
        const raw = encoded(value);
        return raw !== null && writeRaw(key, raw, area);
      }),
    remove: Effect.sync(() => writeRaw(key, null, area)),
    save: (value) => persist(encoded(value)),
    clear: () => persist(null),
  };
};

/** A value stored as JSON, decoded with `schema`. */
export const storedJson = <S extends Pure>(key: string, schema: S): StoredValue<S["Type"]> =>
  make(key, Schema.fromJsonString(schema));

/** A value stored as JSON in this tab's sessionStorage, which a reload keeps and a new tab doesn't. */
export const storedSessionJson = <S extends Pure>(key: string, schema: S): StoredValue<S["Type"]> =>
  make(key, Schema.fromJsonString(schema), "session");

/** A value stored as a raw string; `codec` encodes to a string (for example `Schema.Literals`). */
export const storedString = <S extends Pure & { readonly Encoded: string }>(
  key: string,
  codec: S,
): StoredValue<S["Type"]> => make(key, codec);

/** A boolean stored as `"1"` / `"0"`. */
export const BooleanFlag = Schema.Literals(["1", "0"]).pipe(
  Schema.decodeTo(
    Schema.Boolean,
    SchemaTransformation.transform({
      decode: (raw) => raw === "1",
      encode: (flag): "1" | "0" => (flag ? "1" : "0"),
    }),
  ),
);

const storedCompactSidebar = storedString("t3code.effect.compactSidebar", BooleanFlag);
const storedInAppNotifications = storedString("t3code.effect.inAppNotifications", BooleanFlag);

/** The shell's own preferences, which have no server setting. */
export interface StoredAppPreferences {
  readonly compactSidebar: boolean;
  readonly inAppNotifications: boolean;
}

export const loadStoredPreferences = (): StoredAppPreferences => ({
  compactSidebar: storedCompactSidebar.readOr(false),
  inAppNotifications: storedInAppNotifications.readOr(true),
});

export function saveStoredPreferences(prefs: StoredAppPreferences): void {
  storedCompactSidebar.write(prefs.compactSidebar);
  storedInAppNotifications.write(prefs.inAppNotifications);
}

// One store for the stored Atoms: the browser's localStorage, or memory where there is none.
const storageRuntime = Atom.runtime(
  KeyValueStore.layerStorage(() => browserStorage("local") ?? memoryStorage()),
);

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => void values.delete(key),
    setItem: (key, value) => void values.set(key, value),
  };
}

/**
 * A value kept in localStorage under `key` as JSON, as an Atom: share it with `UiAtom.share` so
 * a component reads it in `init` and writes it with the share's `set` Command.
 */
export const storedAtom = <S extends Pure>(key: string, schema: S, defaultValue: () => S["Type"]) =>
  Atom.kvs({ runtime: storageRuntime, key, schema, defaultValue }).pipe(Atom.keepAlive);

/**
 * What other tabs write to `key` in localStorage (null where they remove it or clear storage); a
 * `storedAtom` does not hear them by itself.
 */
export const otherTabWrites = (key: string): Stream.Stream<string | null> =>
  Stream.callback<string | null>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        if (typeof window === "undefined") return null;
        const listener = (event: StorageEvent) => {
          if (event.key === key || event.key === null) Queue.offerUnsafe(queue, event.newValue);
        };
        window.addEventListener("storage", listener);
        return listener;
      }),
      (listener) =>
        Effect.sync(() => {
          if (listener !== null) window.removeEventListener("storage", listener);
        }),
    ).pipe(Effect.asVoid),
  );

/**
 * A synchronous read of what `storedAtom(key, schema, …)` saved, for a listener that runs outside
 * the component tree and its `reads`. It decodes again only when the stored text changed.
 */
export const storedAtomSnapshot = <S extends Pure>(
  key: string,
  schema: S,
  defaultValue: () => S["Type"],
) => {
  const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.toCodecJson(schema)));
  let raw: string | null = null;
  let value: S["Type"] = defaultValue();
  return (): S["Type"] => {
    const next = readRaw(key);
    if (next !== raw) {
      raw = next;
      value = next === null ? defaultValue() : Option.getOrElse(decode(next), defaultValue);
    }
    return value;
  };
};
