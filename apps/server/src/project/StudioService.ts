import {
  CommandId,
  ProjectId,
  type StudioConvertProjectInput,
  type StudioCreateInput,
  type StudioCreateResult,
  ThreadId,
} from "@t3tools/contracts";
import { newProjectFolderName } from "@t3tools/shared/path";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { scratchFolderRoot } from "./ManagedProjectFolders.ts";
import * as ProjectService from "./ProjectService.ts";

const MAX_STUDIO_FOLDER_ATTEMPTS = 100;
const MAX_STUDIO_INSTRUCTIONS_CHARS = 12_000;
export const STUDIO_INSTRUCTIONS_FILE = "INSTRUCTIONS.md";
export const STUDIO_FILES_DIR = "files";

export const studioFolderRoot = (baseDir: string, path: Path.Path) =>
  path.resolve(baseDir, "studios");

export function buildStudioTurnInstructions(input: {
  readonly studioTitle: string;
  readonly isMainChat: boolean;
  readonly instructions: string;
}): string {
  const parts: string[] = [];
  if (input.isMainChat) {
    parts.push(
      `## Cue Studio: ${input.studioTitle}\n\n` +
        "You are the main coordinator chat for this Studio. Answer quick questions directly. " +
        "For larger or multi-part work, split independent tasks into parallel threads with `delegate_task` " +
        '(use `isolation: "worktree"` for code edits in linked projects) so work progresses side by side. ' +
        `Save durable notes and deliverables in \`${STUDIO_FILES_DIR}/\` so they appear in the Context tab, ` +
        "and post concise roll-up updates when delegated threads finish or need a decision from the user.",
    );
  } else {
    parts.push(
      `## Cue Studio: ${input.studioTitle}\n\n` +
        `This thread belongs to the Studio "${input.studioTitle}". Follow the Studio instructions below and save shared deliverables in \`${STUDIO_FILES_DIR}/\` when appropriate.`,
    );
  }
  const trimmed = input.instructions.trim();
  if (trimmed.length > 0) {
    const body =
      trimmed.length > MAX_STUDIO_INSTRUCTIONS_CHARS
        ? `${trimmed.slice(0, MAX_STUDIO_INSTRUCTIONS_CHARS)}\n\n[Studio instructions truncated]`
        : trimmed;
    parts.push(`### Studio instructions\n\n${body}`);
  }
  return parts.join("\n\n");
}

export class StudioFolderError extends Schema.TaggedError<StudioFolderError>()(
  "StudioFolderError",
  {
    folder: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to prepare the folder for the new Studio.";
  }
}

export class StudioCreateError extends Schema.TaggedError<StudioCreateError>()(
  "StudioCreateError",
  {
    workspaceRoot: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to create the Studio.";
  }
}

export class StudioConvertError extends Schema.TaggedError<StudioConvertError>()(
  "StudioConvertError",
  {
    projectId: ProjectId,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export type StudioServiceError = StudioFolderError | StudioCreateError | StudioConvertError;

export class StudioService extends Context.Service<
  StudioService,
  {
    readonly createStudio: (
      input: StudioCreateInput,
    ) => Effect.Effect<StudioCreateResult, StudioServiceError>;
    readonly convertProjectToStudio: (
      input: StudioConvertProjectInput,
    ) => Effect.Effect<StudioCreateResult, StudioServiceError>;
  }
>()("t3/project/StudioService") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const projects = yield* ProjectService.ProjectService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;

  const studiosRoot = studioFolderRoot(config.baseDir, path);

  const claimStudioFolder = Effect.fn("StudioService.claimStudioFolder")(function* (name: string) {
    yield* fileSystem
      .makeDirectory(studiosRoot, { recursive: true })
      .pipe(Effect.mapError((cause) => new StudioFolderError({ folder: studiosRoot, cause })));
    const folderName = newProjectFolderName(name);
    for (let attempt = 1; attempt <= MAX_STUDIO_FOLDER_ATTEMPTS; attempt++) {
      const candidate = path.join(
        studiosRoot,
        attempt === 1 ? folderName : `${folderName}-${attempt}`,
      );
      const claimed = yield* fileSystem.makeDirectory(candidate).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => Effect.succeed(false),
        ),
        Effect.mapError((cause) => new StudioFolderError({ folder: candidate, cause })),
      );
      if (claimed) {
        yield* fileSystem
          .makeDirectory(path.join(candidate, STUDIO_FILES_DIR), { recursive: true })
          .pipe(Effect.mapError((cause) => new StudioFolderError({ folder: candidate, cause })));
        return candidate;
      }
    }
    return yield* new StudioFolderError({
      folder: path.join(studiosRoot, folderName),
      cause: `Every Studio folder name for "${folderName}" is taken.`,
    });
  });

  const createStudio: StudioService["Service"]["createStudio"] = Effect.fn(
    "StudioService.createStudio",
  )(function* (input) {
    const workspaceRoot = yield* claimStudioFolder(input.name);
    const removeFolder = fileSystem
      .remove(workspaceRoot, { recursive: true })
      .pipe(Effect.ignoreCause);

    const [projectUuid, threadUuid] = yield* Effect.all([random.uuidV4(), random.uuidV4()]).pipe(
      Effect.mapError((cause) => new StudioCreateError({ workspaceRoot, cause })),
      Effect.onError(() => removeFolder),
    );
    const projectId = ProjectId.make(projectUuid);
    const mainThreadId = ThreadId.make(threadUuid);

    const project = yield* projects
      .create({
        commandId: CommandId.make(`studio-project:${projectId}`),
        projectId,
        title: input.name,
        workspaceRoot,
        defaultModelSelection: input.modelSelection,
        studioMainThreadId: mainThreadId,
      })
      .pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) ||
          Option.exists(
            Cause.findErrorOption(exit.cause),
            (error) => error._tag === "ProjectConflictError",
          )
            ? Effect.void
            : projects.getByWorkspaceRoot(workspaceRoot, { includeDeleted: true }).pipe(
                Effect.flatMap((owner) => (Option.isNone(owner) ? removeFolder : Effect.void)),
                Effect.ignoreCause,
              ),
        ),
        Effect.mapError((cause) => new StudioCreateError({ workspaceRoot, cause })),
      );

    const hasLinkedProjects = (input.linkedProjectIds?.length ?? 0) > 0;
    const hasIcon = input.projectIcon !== undefined;
    if (hasLinkedProjects || hasIcon) {
      yield* projects
        .update({
          commandId: CommandId.make(`studio-project-meta:${projectId}`),
          projectId: project.id,
          ...(hasLinkedProjects ? { linkedProjectIds: input.linkedProjectIds } : {}),
          ...(hasIcon ? { projectIcon: input.projectIcon } : {}),
        })
        .pipe(Effect.mapError((cause) => new StudioCreateError({ workspaceRoot, cause })));
    }

    yield* orchestrator
      .dispatch({
        type: "thread.create",
        commandId: CommandId.make(`studio-main-thread:${mainThreadId}`),
        threadId: mainThreadId,
        projectId: project.id,
        title: input.name,
        modelSelection: input.modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(Effect.mapError((cause) => new StudioCreateError({ workspaceRoot, cause })));

    const trimmedInstructions = input.instructions?.trim();
    if (trimmedInstructions) {
      yield* fileSystem
        .writeFileString(
          path.join(workspaceRoot, STUDIO_INSTRUCTIONS_FILE),
          `${trimmedInstructions}\n`,
        )
        .pipe(Effect.mapError((cause) => new StudioCreateError({ workspaceRoot, cause })));
    }

    return {
      projectId: project.id,
      mainThreadId,
      workspaceRoot,
    };
  });

  const convertProjectToStudio: StudioService["Service"]["convertProjectToStudio"] = Effect.fn(
    "StudioService.convertProjectToStudio",
  )(function* (input) {
    const stored = yield* projects.getById(input.projectId).pipe(
      Effect.mapError(
        (cause) =>
          new StudioConvertError({
            projectId: input.projectId,
            reason: "Failed to load the project.",
            cause,
          }),
      ),
    );
    if (Option.isNone(stored) || stored.value.deletedAt !== null) {
      return yield* new StudioConvertError({
        projectId: input.projectId,
        reason: "Project not found.",
      });
    }
    const project = stored.value;
    const resolvedScratch = scratchFolderRoot(config.baseDir, path);
    const resolvedWorkspace = path.resolve(project.workspaceRoot);
    const realWorkspace = yield* fileSystem
      .realPath(resolvedWorkspace)
      .pipe(Effect.orElseSucceed(() => resolvedWorkspace));
    const realScratch = yield* fileSystem
      .realPath(resolvedScratch)
      .pipe(Effect.orElseSucceed(() => resolvedScratch));
    if (resolvedWorkspace === resolvedScratch || realWorkspace === realScratch) {
      return yield* new StudioConvertError({
        projectId: input.projectId,
        reason: "Cannot convert the scratch workspace into a Studio.",
      });
    }
    if (project.studioMainThreadId != null) {
      return {
        projectId: project.id,
        mainThreadId: project.studioMainThreadId,
        workspaceRoot: project.workspaceRoot,
      };
    }

    const threadUuid = yield* random.uuidV4().pipe(
      Effect.mapError(
        (cause) =>
          new StudioConvertError({
            projectId: project.id,
            reason: "Failed to allocate a main chat thread for this Studio.",
            cause,
          }),
      ),
    );
    const mainThreadId = ThreadId.make(threadUuid);

    yield* orchestrator
      .dispatch({
        type: "thread.create",
        commandId: CommandId.make(`studio-convert-thread:${project.id}:${mainThreadId}`),
        threadId: mainThreadId,
        projectId: project.id,
        title: project.title,
        modelSelection: input.modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new StudioConvertError({
              projectId: project.id,
              reason: "Failed to create the Studio main chat thread.",
              cause,
            }),
        ),
      );

    yield* projects
      .update({
        commandId: CommandId.make(`studio-convert-project:${project.id}:${mainThreadId}`),
        projectId: project.id,
        studioMainThreadId: mainThreadId,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new StudioConvertError({
              projectId: project.id,
              reason: "Failed to enable Studio mode on this project.",
              cause,
            }),
        ),
      );

    const trimmedInstructions = input.instructions?.trim();
    if (trimmedInstructions) {
      yield* fileSystem
        .writeFileString(
          path.join(project.workspaceRoot, STUDIO_INSTRUCTIONS_FILE),
          `${trimmedInstructions}\n`,
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new StudioConvertError({
                projectId: project.id,
                reason: "Failed to save Studio instructions.",
                cause,
              }),
          ),
        );
    }

    return {
      projectId: project.id,
      mainThreadId,
      workspaceRoot: project.workspaceRoot,
    };
  });

  return StudioService.of({
    createStudio,
    convertProjectToStudio,
  });
});

export const layer = Layer.effect(StudioService, make);
