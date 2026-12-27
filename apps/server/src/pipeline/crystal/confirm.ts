import {
  CrystalChecklist,
  PipelineKnowledgeConflict,
  type CrystalConfirm,
} from "@t3tools/contracts/pipelineKnowledge";
import { validateChecklist } from "@t3tools/shared/crystalChecklist";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as Links from "../references/links.ts";
import { checklistForType, getCrystal, indexCrystalBody } from "./rows.ts";

const encodeChecklist = Schema.encodeSync(Schema.fromJsonString(CrystalChecklist));

// Only the authenticated user route imports this operation.
export const confirmFormal = Effect.fn("Crystal.confirmFormal")(function* (
  id: string,
  edits: typeof CrystalConfirm.Type,
) {
  const sql = yield* SqlClient.SqlClient;
  const links = yield* Links.ReferenceLinks;
  const now = DateTime.formatIso(yield* DateTime.now);
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const candidate = yield* getCrystal(sql, id);
      if (candidate.stage === "formal") return candidate;
      const proposed = edits.checklist ?? candidate.checklist;
      const validation = validateChecklist(candidate.type, proposed);
      if (!validation.ready)
        return yield* new PipelineKnowledgeConflict({ code: "not_ready", validation });

      const checklist = checklistForType(candidate.type, proposed);
      yield* sql`
      UPDATE pipeline_crystals SET stage = 'formal', slot = NULL, dormant = 0, formal_at = ${now},
        updated_at = ${now}, checklist = ${encodeChecklist(checklist)}, name = ${edits.name?.trim() || candidate.name}
      WHERE id = ${id}
    `;
      const formal = yield* getCrystal(sql, id);
      yield* indexCrystalBody(links, formal);
      return formal;
    }),
  );
});
