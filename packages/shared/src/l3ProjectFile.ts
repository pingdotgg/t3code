import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { L3ProjectFile, L3_PROJECT_FILE_SCHEMA_ID } from "@l3tools/contracts";

import { fromLenientJson } from "./schemaJson.ts";

export const L3ProjectFileFromJson = fromLenientJson(L3ProjectFile);

const decodeL3ProjectFile = Schema.decodeExit(L3ProjectFileFromJson);

export function parseL3ProjectFile(contents: string): L3ProjectFile | null {
  const decoded = decodeL3ProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}

export function buildL3ProjectFileJsonSchema(): Record<string, unknown> {
  const document = Schema.toJsonSchemaDocument(L3ProjectFile, { onExcessProperty: "error" });
  const jsonSchema: Record<string, unknown> = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: L3_PROJECT_FILE_SCHEMA_ID,
    ...document.schema,
  };
  if (document.definitions && Object.keys(document.definitions).length > 0) {
    jsonSchema.$defs = document.definitions;
  }
  return jsonSchema;
}
