import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { readStoredText } from "./storage.ts";

// apps/web's uiStateStore key, then the older renderer-state keys it still reads.
const APPS_WEB_UI_STATE_KEYS = [
  "t3code:ui-state:v1",
  "t3code:renderer-state:v8",
  "t3code:renderer-state:v7",
  "t3code:renderer-state:v6",
  "t3code:renderer-state:v5",
  "t3code:renderer-state:v4",
  "t3code:renderer-state:v3",
  "codething:renderer-state:v4",
  "codething:renderer-state:v3",
  "codething:renderer-state:v2",
  "codething:renderer-state:v1",
];

/** apps/web's UI state file as it last saved it, under its current key or an older one. */
export const readAppsWebUiState = (): string | null => {
  for (const key of APPS_WEB_UI_STATE_KEYS) {
    const raw = readStoredText(key);
    if (raw !== null && raw.length > 0) return raw;
  }
  return null;
};

const decodeState = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

/** One field of apps/web's UI state, decoded with `schema`; none when absent or unreadable. */
export const appsWebUiStateField = <S extends Schema.Top & { readonly DecodingServices: never }>(
  field: string,
  schema: S,
): Option.Option<S["Type"]> => {
  const raw = readAppsWebUiState();
  if (raw === null) return Option.none();
  const decodeField = Schema.decodeUnknownOption(schema);
  return Option.flatMap(decodeState(raw), (state) => decodeField(state[field]));
};
