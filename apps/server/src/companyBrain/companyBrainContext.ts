import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProjectService from "../project/ProjectService.ts";
import * as CompanyBrain from "./CompanyBrain.ts";

const MAX_CONTEXT_CHARS = 1_500;
const MAX_COLLECTIONS = 6;
const MAX_RECORDS_PER_COLLECTION = 5;

export interface CompanyBrainAppContextEntry {
  readonly key: string;
  readonly text: string;
}

function truncateContext(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export const buildCompanyBrainAppContextFromServices = Effect.fn(
  "companyBrainContext.buildFromServices",
)(function* (
  projectId: ProjectId,
  projects: ProjectService.ProjectService["Service"],
  brain: CompanyBrain.CompanyBrain["Service"],
): Effect.fn.Return<CompanyBrainAppContextEntry | null> {
  const projectShell = yield* projects
    .getShell(projectId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(projectShell)) {
    return null;
  }

  const project = projectShell.value;
  const companyShell =
    project.isCompany === true
      ? Option.some(project)
      : project.companyProjectId != null
        ? yield* projects
            .getShell(project.companyProjectId)
            .pipe(Effect.orElseSucceed(() => Option.none()))
        : Option.none();

  if (Option.isNone(companyShell) || companyShell.value.isCompany !== true) {
    return null;
  }

  const company = companyShell.value;
  const roleLabel =
    project.id === company.id
      ? "General workspace"
      : company.codebaseProjectId === project.id
        ? `Primary codebase (${project.title})`
        : `Project (${project.title})`;

  const collectionsResult = yield* brain
    .listCollections(company.id)
    .pipe(Effect.orElseSucceed(() => null));

  const lines: Array<string> = [`Company: ${company.title}`, `Workspace: ${roleLabel}`];

  const nonEmptyCollections = (collectionsResult?.collections ?? [])
    .filter((collection) => collection.recordCount > 0)
    .slice(0, MAX_COLLECTIONS);

  if (nonEmptyCollections.length > 0) {
    lines.push("Shared Company Brain:");
    for (const collection of nonEmptyCollections) {
      const records = yield* brain
        .listRecords({ projectId: company.id, collection: collection.id })
        .pipe(Effect.orElseSucceed(() => null));
      const titles = (records?.records ?? [])
        .slice(0, MAX_RECORDS_PER_COLLECTION)
        .map((record) => record.title.trim())
        .filter((title) => title.length > 0);
      const suffix =
        collection.recordCount > titles.length
          ? ` (+${collection.recordCount - titles.length} more)`
          : "";
      if (titles.length > 0) {
        lines.push(`- ${collection.label}: ${titles.join(", ")}${suffix}`);
      } else {
        lines.push(`- ${collection.label} (${collection.recordCount} records)`);
      }
    }
    lines.push(
      "Use company brain tools to read full records or save new decisions and notes for this company.",
    );
  }

  return {
    key: "company-brain",
    text: truncateContext(lines.join("\n"), MAX_CONTEXT_CHARS),
  };
});

/**
 * Builds a compact, deduplicable appContext summary of the owning company's brain for any
 * thread running inside a company (general workspace, linked codebase, or child project).
 * Returns null for standalone projects that do not belong to a company.
 */
export const buildCompanyBrainAppContext = Effect.fn("companyBrainContext.build")(function* (
  projectId: ProjectId,
): Effect.fn.Return<CompanyBrainAppContextEntry | null> {
  const maybeProjects = yield* Effect.serviceOption(ProjectService.ProjectService);
  const maybeBrain = yield* Effect.serviceOption(CompanyBrain.CompanyBrain);
  if (Option.isNone(maybeProjects) || Option.isNone(maybeBrain)) {
    return null;
  }
  return yield* buildCompanyBrainAppContextFromServices(
    projectId,
    maybeProjects.value,
    maybeBrain.value,
  );
});
