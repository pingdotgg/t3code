import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { PrTrackingRules, T3ProjectFile, T3_PROJECT_FILE_SCHEMA_URL } from "@t3tools/contracts";

import { fromLenientJson } from "./schemaJson.ts";

export const T3ProjectFileFromJson = fromLenientJson(T3ProjectFile);

const decodeT3ProjectFile = Schema.decodeExit(T3ProjectFileFromJson);

export function parseT3ProjectFile(contents: string): T3ProjectFile | null {
  const decoded = decodeT3ProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}

export function buildT3ProjectFileJsonSchema(): Record<string, unknown> {
  const document = Schema.toJsonSchemaDocument(T3ProjectFile, { onExcessProperty: "error" });
  const tracking = Schema.toJsonSchemaDocument(PrTrackingRules, { onExcessProperty: "error" });
  const schema = document.schema as Record<string, unknown>;
  const properties = schema.properties as Record<string, unknown>;
  properties.prTracking = tracking.schema;
  const jsonSchema: Record<string, unknown> = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: T3_PROJECT_FILE_SCHEMA_URL,
    ...schema,
  };
  const definitions = { ...document.definitions, ...tracking.definitions };
  if (Object.keys(definitions).length > 0) {
    jsonSchema.$defs = definitions;
  }
  return jsonSchema;
}
