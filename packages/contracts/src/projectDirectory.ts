import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ProjectId, TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";

/** Leaves 1 character for a trailing separator within `FILESYSTEM_PATH_MAX_LENGTH` (512). */
export const PROJECT_DIRECTORY_SETTING_MAX_LENGTH = 511;

export function isValidNewProjectsDirectory(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length > PROJECT_DIRECTORY_SETTING_MAX_LENGTH) {
    return false;
  }
  if (trimmed === "" || trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return true;
  }
  if (trimmed.startsWith("/")) {
    return true;
  }
  if (/^[a-zA-Z]:[/\\]/.test(trimmed)) {
    return true;
  }
  return /^\\\\[^\\/]+[\\/]+[^\\/]+/.test(trimmed);
}

const BoundedDirectorySettingString = TrimmedString.check(
  Schema.isMaxLength(PROJECT_DIRECTORY_SETTING_MAX_LENGTH),
);

export const NewProjectsDirectory = BoundedDirectorySettingString.check(
  Schema.makeFilter((value) =>
    isValidNewProjectsDirectory(value)
      ? true
      : "New projects directory must be an absolute path or start with ~.",
  ),
);
export type NewProjectsDirectory = typeof NewProjectsDirectory.Type;

export const ProjectDirectoryFields = {
  newProjectsDirectory: NewProjectsDirectory.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  addProjectBaseDirectory: BoundedDirectorySettingString.pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
  /** Clones default to `<addProjectBaseDirectory>/<host>/<owner>/<repo>`, like ghq. */
  ghqCloneLayout: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
} as const;

export const ProjectDirectoryPatchFields = {
  newProjectsDirectory: Schema.optionalKey(NewProjectsDirectory),
  addProjectBaseDirectory: Schema.optionalKey(BoundedDirectorySettingString),
  ghqCloneLayout: Schema.optionalKey(Schema.Boolean),
} as const;

export const ProjectCreateNewInput = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
});
export type ProjectCreateNewInput = typeof ProjectCreateNewInput.Type;

export const ProjectCreateNewResult = Schema.Struct({
  projectId: ProjectId,
  workspaceRoot: TrimmedNonEmptyString,
  /** The project and its files exist either way. */
  commitError: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ProjectCreateNewResult = typeof ProjectCreateNewResult.Type;
