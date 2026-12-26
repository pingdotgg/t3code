import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import type * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

const record = Schema.Record(Schema.String, Schema.Unknown);
const json = fromLenientJson(record);
const decode = Schema.decodeEffect(json);
export const decodeRecord = Schema.decodeUnknownEffect(record);
export const encode = Schema.encodeEffect(json);

export const read = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, path: string) {
  const raw = yield* fs.readFileString(path).pipe(
    Effect.catchIf(
      (cause) => cause.reason._tag === "NotFound",
      () => Effect.succeed("{}"),
    ),
  );
  return yield* decode(raw.replaceAll("\0", "").trim() === "" ? "{}" : raw);
});

// An automatic save (such as window placement) must keep keys and values only another build understands.
export function patch(
  existing: Readonly<Record<string, unknown>>,
  previous: Readonly<Record<string, unknown>>,
  next: Readonly<Record<string, unknown>>,
) {
  const document = { ...existing };
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    if (!Equal.equals(previous[key], next[key])) document[key] = next[key];
  }
  return document;
}
