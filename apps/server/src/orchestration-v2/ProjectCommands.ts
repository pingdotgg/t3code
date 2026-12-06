import {
  type CommandId,
  type EventId,
  MAX_SCRIPT_ID_LENGTH,
  type ModelSelection,
  type ProjectIconOverride,
  ProjectId,
  type ProjectScript,
  type ProjectThreadFolderOperation,
  type ProjectTrackedFolder,
  SCRIPT_RUN_COMMAND_PATTERN,
  type ThreadEnvMode,
} from "@t3tools/contracts";
import { countProjectMonogramGraphemes } from "@t3tools/shared/projectMonogram";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { UnsequencedProjectEvent } from "../persistence/OrchestrationEventStore.ts";
import type { ProjectRow } from "./ProjectStore.ts";

export interface ProjectCreateCommand {
  readonly type: "project.create";
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly defaultModelSelection?: ModelSelection | null;
  readonly scripts?: ReadonlyArray<ProjectScript>;
  readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder>;
}

export interface ProjectMetaUpdateCommand {
  readonly threadFolderOperation?: ProjectThreadFolderOperation;
  readonly type: "project.meta.update";
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly title?: string;
  readonly workspaceRoot?: string;
  readonly defaultModelSelection?: ModelSelection | null;
  readonly defaultThreadEnvMode?: ThreadEnvMode | null;
  readonly autoPull?: boolean;
  readonly faviconPath?: string | null;
  readonly projectIcon?: ProjectIconOverride | null;
  readonly scripts?: ReadonlyArray<ProjectScript>;
  readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder>;
  readonly pinned?: boolean;
  readonly archived?: boolean;
}

export interface ProjectDeleteCommand {
  readonly type: "project.delete";
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
}

export type ProjectCommand = ProjectCreateCommand | ProjectMetaUpdateCommand | ProjectDeleteCommand;

export class ProjectCommandInvariantError extends Schema.TaggedError<ProjectCommandInvariantError>()(
  "ProjectCommandInvariantError",
  {
    commandType: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `Project command invariant failed (${this.commandType}): ${this.detail}`;
  }
}

export class ProjectCommandMissingProjectError extends Schema.TaggedError<ProjectCommandMissingProjectError>()(
  "ProjectCommandMissingProjectError",
  {
    commandType: Schema.String,
    projectId: ProjectId,
  },
) {
  override get message(): string {
    return `Project '${this.projectId}' does not exist for command '${this.commandType}'.`;
  }
}

export class ProjectWorkspaceConflictError extends Schema.TaggedError<ProjectWorkspaceConflictError>()(
  "ProjectWorkspaceConflictError",
  {
    workspaceRoot: Schema.String,
    conflictingProjectId: ProjectId,
  },
) {
  override get message(): string {
    return `Active project '${this.conflictingProjectId}' already exists for workspace root '${this.workspaceRoot}'.`;
  }
}

export const ProjectCommandRejection = Schema.Union([
  ProjectCommandInvariantError,
  ProjectCommandMissingProjectError,
  ProjectWorkspaceConflictError,
]);
export type ProjectCommandRejection = typeof ProjectCommandRejection.Type;

const ProjectCommandRejectionJson = Schema.fromJsonString(ProjectCommandRejection);
export const encodeProjectCommandRejection = Schema.encodeSync(ProjectCommandRejectionJson);
export const decodeProjectCommandRejection = Schema.decodeUnknownOption(
  ProjectCommandRejectionJson,
);

export interface ProjectCommandState {
  readonly folderThreadProjectId?: ProjectId | null;
  readonly folderThreadIsSubagent?: boolean;
  /** The target project's row, including a soft-deleted one; only create sees deleted rows as taken. */
  readonly project: ProjectRow | undefined;
  readonly workspaceOwner: ProjectRow | undefined;
}

const monogramSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const isScriptRunCommand = Schema.is(SCRIPT_RUN_COMMAND_PATTERN);

/** Read state and commit the planned event under the project lock. */
export function planProjectCommand(input: {
  readonly command: ProjectCommand;
  readonly state: ProjectCommandState;
  readonly eventId: EventId;
  readonly now: DateTime.Utc;
}): Result.Result<UnsequencedProjectEvent, ProjectCommandRejection> {
  const { command, state } = input;
  const invariant = (detail: string) =>
    Result.fail(new ProjectCommandInvariantError({ commandType: command.type, detail }));
  const missingProject = () =>
    Result.fail(
      new ProjectCommandMissingProjectError({
        commandType: command.type,
        projectId: command.projectId,
      }),
    );
  const activeProject = state.project?.deletedAt === null ? state.project : undefined;
  const requireWorkspaceAvailable = (workspaceRoot: string) =>
    state.workspaceOwner === undefined || state.workspaceOwner.projectId === command.projectId
      ? undefined
      : new ProjectWorkspaceConflictError({
          workspaceRoot,
          conflictingProjectId: state.workspaceOwner.projectId,
        });
  const invalidScriptId = (
    scripts: ReadonlyArray<ProjectScript> | undefined,
    existingIds?: ReadonlySet<string>,
  ) => {
    if (scripts === undefined) return undefined;
    for (const script of scripts) {
      if (!existingIds?.has(script.id) && !isScriptRunCommand(`script.${script.id}.run`)) {
        return invariant(
          `Script IDs must be 1-${MAX_SCRIPT_ID_LENGTH} lowercase letters, digits or hyphens, starting with a letter or digit (got ${script.id.length} characters).`,
        );
      }
    }
    return undefined;
  };
  const occurredAt = DateTime.formatIso(input.now);
  const base = {
    eventId: input.eventId,
    aggregateKind: "project" as const,
    aggregateId: command.projectId,
    occurredAt,
    commandId: command.commandId,
    causationEventId: null,
    correlationId: command.commandId,
    metadata: {},
  };

  switch (command.type) {
    case "project.create": {
      if (state.project !== undefined) {
        return invariant(
          `Project '${command.projectId}' already exists and cannot be created twice.`,
        );
      }
      const scriptError = invalidScriptId(command.scripts);
      if (scriptError !== undefined) return scriptError;
      const conflict = requireWorkspaceAvailable(command.workspaceRoot);
      if (conflict !== undefined) return Result.fail(conflict);
      return Result.succeed({
        ...base,
        type: "project.created",
        payload: {
          projectId: command.projectId,
          title: command.title,
          workspaceRoot: command.workspaceRoot,
          defaultModelSelection: command.defaultModelSelection ?? null,
          faviconPath: null,
          projectIcon: null,
          scripts: command.scripts ?? [],
          ...(command.trackedFolders === undefined || command.trackedFolders.length === 0
            ? {}
            : { trackedFolders: command.trackedFolders }),
          createdAt: occurredAt,
          updatedAt: occurredAt,
        },
      });
    }

    case "project.meta.update": {
      const project = activeProject;
      if (project === undefined) return missingProject();
      let threadFolders = project.threadFolders ?? [];
      const operation = command.threadFolderOperation;
      if (operation !== undefined) {
        if (operation.type === "move" && state.folderThreadProjectId !== command.projectId) {
          return invariant("The thread does not belong to this project.");
        }
        if (operation.type === "move" && state.folderThreadIsSubagent) {
          return invariant("Subagents stay in their parent thread's folder.");
        }
        const folderId = operation.type === "move" ? operation.folderId : operation.id;
        const folder = threadFolders.find((entry) => entry.id === folderId);
        if (operation.type === "create") {
          if (folder !== undefined) return invariant("Folder already exists.");
          threadFolders = [
            ...threadFolders,
            { id: operation.id, name: operation.name, threadIds: [] },
          ];
        } else {
          if (folderId !== null && folder === undefined)
            return invariant("Folder no longer exists.");
          switch (operation.type) {
            case "rename":
              threadFolders = threadFolders.map((entry) =>
                entry.id === operation.id ? { ...entry, name: operation.name } : entry,
              );
              break;
            case "delete":
              threadFolders = threadFolders.filter((entry) => entry.id !== operation.id);
              break;
            case "move":
              threadFolders = threadFolders.map((entry) => ({
                ...entry,
                threadIds: [
                  ...entry.threadIds.filter((id) => id !== operation.threadId),
                  ...(entry.id === operation.folderId ? [operation.threadId] : []),
                ],
              }));
              break;
          }
        }
      }
      if (
        command.projectIcon?.kind === "monogram" &&
        countProjectMonogramGraphemes(command.projectIcon.text, monogramSegmenter) > 2
      ) {
        return invariant("Project monograms must contain at most two characters.");
      }
      if (command.scripts !== undefined) {
        // Allow editing or removing persisted invalid script ids, while rejecting new invalid ids.
        const scriptError = invalidScriptId(
          command.scripts,
          new Set(project.scripts.map((script) => script.id)),
        );
        if (scriptError !== undefined) return scriptError;
      }
      if (command.workspaceRoot !== undefined) {
        const conflict = requireWorkspaceAvailable(command.workspaceRoot);
        if (conflict !== undefined) return Result.fail(conflict);
      }
      return Result.succeed({
        ...base,
        type: "project.meta-updated",
        payload: {
          projectId: command.projectId,
          ...(command.title === undefined ? {} : { title: command.title }),
          ...(command.workspaceRoot === undefined ? {} : { workspaceRoot: command.workspaceRoot }),
          ...(command.defaultModelSelection === undefined
            ? {}
            : { defaultModelSelection: command.defaultModelSelection }),
          ...(command.defaultThreadEnvMode === undefined
            ? {}
            : { defaultThreadEnvMode: command.defaultThreadEnvMode }),
          ...(command.autoPull === undefined ? {} : { autoPull: command.autoPull }),
          ...(command.faviconPath === undefined ? {} : { faviconPath: command.faviconPath }),
          ...(command.projectIcon === undefined ? {} : { projectIcon: command.projectIcon }),
          ...(command.scripts === undefined ? {} : { scripts: command.scripts }),
          ...(operation === undefined ? {} : { threadFolders }),
          ...(command.trackedFolders === undefined
            ? {}
            : { trackedFolders: command.trackedFolders }),
          // Repeating a pin or archive keeps the original time.
          ...(command.pinned === undefined
            ? {}
            : { pinnedAt: command.pinned ? (project.pinnedAt ?? occurredAt) : null }),
          ...(command.archived === undefined
            ? {}
            : { archivedAt: command.archived ? (project.archivedAt ?? occurredAt) : null }),
          updatedAt: occurredAt,
        },
      });
    }

    case "project.delete": {
      if (activeProject === undefined) return missingProject();
      // Thread children are deleted by ProjectService before this event commits.
      return Result.succeed({
        ...base,
        type: "project.deleted",
        payload: { projectId: command.projectId, deletedAt: occurredAt },
      });
    }
  }
}
