import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  migrateClientSettingsDefaults,
} from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";

import { fromLenientJson } from "./schemaJson.ts";

/** The desktop app keeps its client settings in this file in its state directory. */
export const CLIENT_SETTINGS_FILE_NAME = "client-settings.json";

const decodeClientSettingsDocument = Schema.decodeEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);
/** Reads saved client settings. A value this build cannot read uses its default; the rest load. */
export const SavedClientSettings = ClientSettingsSchema.mapFields(
  (fields) =>
    Record.map(fields, (field: Schema.Top, key) =>
      field.pipe(
        Schema.catchDecoding(() =>
          Effect.succeed(Option.fromUndefinedOr(DEFAULT_CLIENT_SETTINGS[key])),
        ),
      ),
    ) as unknown as typeof fields,
);
const decodeClientSettingsValue = Schema.decodeUnknownEffect(SavedClientSettings);

/** Decodes the file's `{ settings: {...} }` document or its flat legacy shape. */
export const decodeClientSettingsJson = Effect.fnUntraced(function* (raw: string) {
  const document = yield* decodeClientSettingsDocument(raw);
  // Select the shape before validation so invalid legacy settings cannot become defaults.
  const stored = Object.hasOwn(document, "settings") ? document.settings : document;
  return yield* decodeClientSettingsValue(
    stored !== null && typeof stored === "object" && !Array.isArray(stored)
      ? migrateClientSettingsDefaults(stored as Record<string, unknown>)
      : stored,
  );
});
