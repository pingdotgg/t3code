import {
  Crystal,
  CrystalMaterialRef,
  PipelineKnowledgeMissing,
  type CrystalChecklist,
} from "@t3tools/contracts/pipelineKnowledge";
import { CHECKLIST_SPECS, crystalBody } from "@t3tools/shared/crystalChecklist";
import { formatReferenceUri } from "@t3tools/shared/pipelineReferences";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as Links from "../references/links.ts";

export const crystalColumns = (sql: SqlClient.SqlClient) => sql`
  id, name, origin, stage, type, slot, dormant, notified, checklist,
  created_at AS createdAt, updated_at AS updatedAt, formal_at AS formalAt
`;

const CrystalRow = Crystal.mapFields((fields) => ({
  ...fields,
  dormant: Schema.BooleanFromBit,
  notified: Schema.BooleanFromBit,
  checklist: Schema.fromJsonString(fields.checklist),
}));

const decodeRow = Schema.decodeUnknownSync(CrystalRow);
export const decodeCrystal = (input: unknown) => decodeRow(input);
export const decodeMaterial = Schema.decodeUnknownSync(Schema.fromJsonString(CrystalMaterialRef));
export const decodeBundleAnchors = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

export const getCrystal = Effect.fn("CrystalStore.get")(function* (
  sql: SqlClient.SqlClient,
  id: string,
) {
  const [row] = yield* sql`SELECT ${crystalColumns(sql)} FROM pipeline_crystals WHERE id = ${id}`;
  if (!row) return yield* new PipelineKnowledgeMissing({ code: "not_found" });
  return decodeCrystal(row);
});

export function checklistForType(
  type: Crystal["type"],
  checklist: CrystalChecklist,
): CrystalChecklist {
  if (!type) return {};
  return Object.fromEntries(
    CHECKLIST_SPECS[type].flatMap((field) => {
      const entry = checklist[field];
      return entry ? [[field, entry]] : [];
    }),
  );
}

export const indexCrystalBody = Effect.fn("CrystalStore.indexBody")(function* (
  links: Links.ReferenceLinks["Service"],
  crystal: Crystal,
) {
  yield* links.indexBody(
    formatReferenceUri("crystal", crystal.id),
    crystalBody(crystal),
    crystal.updatedAt,
  );
});
