import { ClientSettingsSchema, type SparseClientSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { fromLenientJson } from "./schemaJson.ts";

/** The desktop app keeps its client settings in this file in its state directory. */
export const CLIENT_SETTINGS_FILE_NAME = "client-settings.json";

const decodeClientSettingsDocument = Schema.decodeEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeClientSettingsValue = Schema.decodeUnknownEffect(ClientSettingsSchema);
// Server settings own these now, and the client copies only seed their migration.
const SERVER_OWNED_KEYS = new Set(["favorites", "providerModelPreferences"]);

const decodeClientSettingsFile = Effect.fnUntraced(function* (raw: string) {
  const document = yield* decodeClientSettingsDocument(raw);
  // Select the shape before validation so invalid legacy settings cannot become defaults.
  const source = Object.hasOwn(document, "settings") ? document.settings : document;
  return { source, settings: yield* decodeClientSettingsValue(source) };
});

/** Decodes the file's `{ settings: {...} }` document or its flat legacy shape. */
export const decodeClientSettingsJson = Effect.fnUntraced(function* (raw: string) {
  return (yield* decodeClientSettingsFile(raw)).settings;
});

/** Validates the file like `decodeClientSettingsJson`, keeping only the keys it sets, as written. */
export const decodeDeclaredClientSettingsJson = Effect.fnUntraced(function* (raw: string) {
  const { source } = yield* decodeClientSettingsFile(raw);
  const declared: SparseClientSettings = Object.fromEntries(
    Object.entries(source as Record<string, unknown>).filter(
      ([key]) => Object.hasOwn(ClientSettingsSchema.fields, key) && !SERVER_OWNED_KEYS.has(key),
    ),
  );
  return declared;
});
