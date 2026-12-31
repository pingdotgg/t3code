import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { DumeProjectFile } from "@dume/contracts/dumeProjectFile";

import { fromLenientJson } from "./schemaJson.ts";

export const DumeProjectFileFromJson = fromLenientJson(DumeProjectFile);

const decodeDumeProjectFile = Schema.decodeExit(DumeProjectFileFromJson);

export function parseDumeProjectFile(contents: string): DumeProjectFile | null {
  const decoded = decodeDumeProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}
