import { assert, it } from "@effect/vitest";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { CompanyBrainCollectionId, CompanyBrainRecordId } from "@t3tools/contracts/companyBrain";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectService from "../project/ProjectService.ts";
import * as CompanyBrain from "./CompanyBrain.ts";
import { buildCompanyBrainAppContext } from "./companyBrainContext.ts";

function makeShell(
  id: string,
  title: string,
  extra?: Partial<OrchestrationProjectShell>,
): OrchestrationProjectShell {
  return {
    id: ProjectId.make(id),
    title,
    workspaceRoot: `/tmp/${id}`,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...extra,
  };
}

it.effect("returns null for standalone projects that do not belong to a company", () =>
  Effect.gen(function* () {
    const standalone = makeShell("proj-standalone", "Standalone App");
    const layer = Layer.mergeAll(
      Layer.mock(ProjectService.ProjectService)({
        getShell: () => Effect.succeedSome(standalone),
      }),
      Layer.mock(CompanyBrain.CompanyBrain)({}),
    );

    const context = yield* buildCompanyBrainAppContext(standalone.id).pipe(Effect.provide(layer));
    assert.isNull(context);
  }),
);

it.effect("injects shared company brain summary for a company's codebase and child projects", () =>
  Effect.gen(function* () {
    const company = makeShell("proj-company", "Struvia", {
      isCompany: true,
      codebaseProjectId: ProjectId.make("proj-codebase"),
    });
    const codebase = makeShell("proj-codebase", "struvia-app", {
      companyProjectId: company.id,
    });
    const notesId = CompanyBrainCollectionId.make("notes");

    const layer = Layer.mergeAll(
      Layer.mock(ProjectService.ProjectService)({
        getShell: (id) => {
          if (id === company.id) return Effect.succeedSome(company);
          if (id === codebase.id) return Effect.succeedSome(codebase);
          return Effect.succeedNone;
        },
      }),
      Layer.mock(CompanyBrain.CompanyBrain)({
        listCollections: (projectId) => {
          assert.equal(projectId, company.id);
          return Effect.succeed({
            collections: [
              {
                id: notesId,
                label: "Notes",
                description: "Company notes",
                stageField: "",
                stages: [],
                recordCount: 2,
              },
            ],
            malformed: [],
          });
        },
        listRecords: ({ projectId, collection }) => {
          assert.equal(projectId, company.id);
          assert.equal(collection, notesId);
          return Effect.succeed({
            collection: {
              id: notesId,
              label: "Notes",
              description: "Company notes",
              stageField: "",
              stages: [],
              recordCount: 2,
            },
            records: [
              {
                collection: notesId,
                id: CompanyBrainRecordId.make("q2-goals"),
                path: "company/notes/q2-goals.md",
                title: "Q2 Launch Goals",
                fields: {},
                updatedAt: null,
              },
              {
                collection: notesId,
                id: CompanyBrainRecordId.make("pricing"),
                path: "company/notes/pricing.md",
                title: "Pricing Strategy",
                fields: {},
                updatedAt: null,
              },
            ],
            fields: [],
            truncated: false,
            malformed: [],
          });
        },
      }),
    );

    const context = yield* buildCompanyBrainAppContext(codebase.id).pipe(Effect.provide(layer));
    assert.isNotNull(context);
    assert.equal(context!.key, "company-brain");
    assert.include(context!.text, "Company: Struvia");
    assert.include(context!.text, "Primary codebase (struvia-app)");
    assert.include(context!.text, "Q2 Launch Goals");
    assert.include(context!.text, "Pricing Strategy");
    assert.isAtMost(context!.text.length, 1_500);
  }),
);
