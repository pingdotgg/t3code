import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { storedJson } from "../../lib/storage.ts";

/** Per viewer, as apps/web's worktreeRepositoryChoiceStore: what each project's new worktrees take. */
const WorktreeChoices = Schema.Struct({
  /** Per project, the repositories last chosen for a new worktree thread. */
  chosenByProject: Schema.Record(Schema.String, Schema.Array(Schema.String)).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  /** Per project, the branch its repositories start from where they have it. */
  baseBranchByProject: Schema.Record(Schema.String, Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
});
type WorktreeChoices = typeof WorktreeChoices.Type;

// apps/web's key, in the `{ state, version }` file its persisted store writes, so both apps
// remember the same choices.
const PersistedChoices = Schema.Struct({ state: WorktreeChoices, version: Schema.Number }).pipe(
  Schema.decodeTo(
    Schema.toType(WorktreeChoices),
    SchemaTransformation.transform({
      decode: (file) => file.state,
      encode: (state) => ({ state, version: 0 }),
    }),
  ),
);

export const worktreeChoicesStore = storedJson(
  "t3code:worktree-repository-choices:v1",
  PersistedChoices,
);

const EMPTY_CHOICES: WorktreeChoices = { chosenByProject: {}, baseBranchByProject: {} };

export const worktreeChoiceKey = (project: {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
}) => `${project.environmentId}\u0000${project.id}`;

export const RememberedWorktreeChoice = Schema.Struct({
  /** Undefined before the project's first choice; a new draft then takes the server's default. */
  repositories: Schema.optional(Schema.Array(Schema.String)),
  /** Empty until the user names one: each repository then starts from its own default branch. */
  baseBranch: Schema.String,
});
export type RememberedWorktreeChoice = typeof RememberedWorktreeChoice.Type;

export const rememberedChoiceOf = (
  choices: WorktreeChoices | undefined,
  key: string,
): RememberedWorktreeChoice => {
  const repositories = choices?.chosenByProject[key];
  return {
    ...(repositories === undefined ? {} : { repositories }),
    baseBranch: choices?.baseBranchByProject[key] ?? "",
  };
};

export const rememberChoice = (
  current: WorktreeChoices | undefined,
  key: string,
  change: { readonly repositories?: ReadonlyArray<string>; readonly baseBranch?: string },
): WorktreeChoices => {
  const base = current ?? EMPTY_CHOICES;
  return {
    chosenByProject:
      change.repositories === undefined
        ? base.chosenByProject
        : { ...base.chosenByProject, [key]: change.repositories },
    baseBranchByProject:
      change.baseBranch === undefined
        ? base.baseBranchByProject
        : { ...base.baseBranchByProject, [key]: change.baseBranch },
  };
};

/**
 * apps/web's resolveBranchSelectionTarget for a draft's checkout: a ref checked out in another
 * worktree moves the draft there; the default branch leaves a worktree for the project's checkout.
 */
export const worktreeAfterBranchPick = (input: {
  readonly projectCwd: string;
  readonly activeWorktreePath: string | null;
  readonly ref: { readonly isDefault: boolean; readonly worktreePath: string | null };
}): string | null => {
  const { ref } = input;
  if (ref.worktreePath !== null) {
    // A checkout containing the project folder is the project's own.
    return workspaceRelativeFilePath(input.projectCwd, ref.worktreePath) !== null
      ? null
      : ref.worktreePath;
  }
  return input.activeWorktreePath !== null && ref.isDefault ? null : input.activeWorktreePath;
};

/**
 * apps/web's resolveDefaultWorktreeBaseBranch: the base a New worktree takes without a pick. Only a
 * listed ref qualifies: during a clone the status names an unborn HEAD that no ref backs.
 */
export const defaultWorktreeBaseBranch = (
  refs: ReadonlyArray<{
    readonly name: string;
    readonly isDefault: boolean;
    readonly current: boolean;
  }>,
): string | null =>
  (refs.find((ref) => ref.isDefault) ?? refs.find((ref) => ref.current))?.name ?? null;
