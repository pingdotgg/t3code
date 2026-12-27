import * as Schema from "effect/Schema";

import { IsoDateTime, NonBlankString, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { RepositoryIdentity, ThreadEnvMode } from "./environment.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProjectScript, ProjectTrackedFolders, ReceivedProjectIcon } from "./project.ts";

export const OrchestrationProjectShell = Schema.Struct({
  id: ProjectId,
  title: TrimmedNonEmptyString,
  // Set once someone renames the project. A folder-default title can equal the
  // repository name, so grouped labels need this to tell a chosen name apart.
  hasCustomTitle: Schema.optional(Schema.Boolean),
  createdAsNewProject: Schema.optional(Schema.Boolean),
  workspaceRoot: TrimmedNonEmptyString,
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  defaultThreadEnvMode: Schema.optional(Schema.NullOr(ThreadEnvMode)),
  // Opt-in because background sync performs network I/O and may move the checkout.
  autoPull: Schema.optional(Schema.Boolean),
  faviconPath: Schema.optional(Schema.NullOr(NonBlankString)),
  projectIcon: Schema.optional(Schema.NullOr(ReceivedProjectIcon)),
  scripts: Schema.Array(ProjectScript),
  // Absent from older servers; that means a single-folder project.
  trackedFolders: Schema.optional(ProjectTrackedFolders),
  // Pinned projects lead project pickers; archived ones leave them. Optional so older servers decode.
  pinnedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  archivedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestrationProjectShell = typeof OrchestrationProjectShell.Type;

export type ShellScalarDefault = string | number | boolean;

export type ShellFieldPolicy<V, Derived extends boolean> =
  | "keep"
  | (null extends V ? "null" : never)
  | (readonly [] extends V ? "empty-array" : never)
  | (Extract<V, ShellScalarDefault> extends never
      ? never
      : { readonly default: Extract<V, ShellScalarDefault> })
  | (Derived extends true ? "derived" : never);

export type ShellWirePolicy<T, DerivedKeys extends keyof T> = {
  readonly [K in keyof T]-?: ShellFieldPolicy<T[K], K extends DerivedKeys ? true : false>;
};

export const PROJECT_SHELL_WIRE_POLICY = {
  id: "keep",
  title: "keep",
  hasCustomTitle: "keep",
  createdAsNewProject: "keep",
  workspaceRoot: "keep",
  repositoryIdentity: "keep",
  defaultModelSelection: "null",
  defaultThreadEnvMode: "keep",
  autoPull: "keep",
  faviconPath: "keep",
  projectIcon: "keep",
  scripts: "empty-array",
  trackedFolders: "keep",
  pinnedAt: "keep",
  archivedAt: "keep",
  createdAt: "keep",
  updatedAt: "derived",
} as const satisfies ShellWirePolicy<typeof OrchestrationProjectShell.Encoded, "updatedAt">;
