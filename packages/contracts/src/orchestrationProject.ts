import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonBlankString,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { RepositoryIdentity, ThreadEnvMode } from "./environment.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProjectScript, ProjectTrackedFolders, ReceivedProjectIcon } from "./project.ts";

export const OrchestrationProjectShell = Schema.Struct({
  id: ProjectId,
  title: TrimmedNonEmptyString,
  // Set once someone renames the project. A folder-default title can equal the
  // repository name, so grouped labels need this to tell a chosen name apart.
  hasCustomTitle: Schema.optional(Schema.Boolean),
  workspaceRoot: TrimmedNonEmptyString,
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  defaultThreadEnvMode: Schema.optional(Schema.NullOr(ThreadEnvMode)),
  // Opt-in because background sync performs network I/O and may move the checkout.
  autoPull: Schema.optional(Schema.Boolean),
  faviconPath: Schema.optional(Schema.NullOr(NonBlankString)),
  projectIcon: Schema.optional(Schema.NullOr(ReceivedProjectIcon)),
  scripts: Schema.Array(ProjectScript),
  /** Projects every thread of this one also belongs to; optional for older servers. */
  linkedProjectIds: Schema.optional(Schema.Array(ProjectId)),
  /** Present on Cue Studios: the persistent lead thread that coordinates this Studio. */
  studioMainThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  // Absent from older servers; that means a single-folder project.
  trackedFolders: Schema.optional(ProjectTrackedFolders),
  // Pinned projects lead project pickers; archived ones leave them. Optional so older servers decode.
  pinnedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  archivedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestrationProjectShell = typeof OrchestrationProjectShell.Type;

export const isStudioProject = (
  project: { readonly studioMainThreadId?: ThreadId | null | undefined } | null | undefined,
): boolean => project?.studioMainThreadId != null;
