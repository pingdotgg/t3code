import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  StudioConvertProjectInput,
  StudioCreateInput,
  StudioCreateResult,
} from "@t3tools/contracts/project";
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
const MAX_STUDIO_MEMORY_FILES = 20;
const MAX_STUDIO_MEMORY_CHARS = 8_000;
const MAX_STUDIO_CONTEXT_FILES = 30;
export const STUDIO_INSTRUCTIONS_FILE = "INSTRUCTIONS.md";
export const STUDIO_FILES_DIR = "files";
export const STUDIO_MEMORY_DIR = "memory";

export interface StudioMemoryEntry {
  readonly name: string;
  readonly content: string;
}

export interface StudioTurnLinkedProject {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
}

export interface StudioTurnTrackedFolder {
  readonly name: string;
  readonly path: string;
}

export interface StudioTurnThreadSummary {
  readonly id: ThreadId;
  readonly title: string;
  readonly status: "needs-you" | "active" | "idle" | "resolved";
  readonly projectTitle?: string;
}

export interface StudioTurnContextInput {
  readonly studioTitle: string;
  readonly studioWorkspaceRoot?: string;
  readonly isMainChat: boolean;
  readonly instructions: string;
  readonly memoryFiles?: ReadonlyArray<StudioMemoryEntry>;
  readonly contextFiles?: ReadonlyArray<string>;
  readonly linkedProjects?: ReadonlyArray<StudioTurnLinkedProject>;
  readonly trackedFolders?: ReadonlyArray<StudioTurnTrackedFolder>;
  readonly threads?: ReadonlyArray<StudioTurnThreadSummary>;
}

export const readStudioTurnContextFiles = Effect.fn("StudioService.readStudioTurnContextFiles")(
  function* (fileSystem: FileSystem.FileSystem, path: Path.Path, workspaceRoot: string) {
    const instructions = yield* fileSystem
      .readFileString(path.join(workspaceRoot, STUDIO_INSTRUCTIONS_FILE))
      .pipe(Effect.orElseSucceed(() => ""));

    const memoryDir = path.join(workspaceRoot, STUDIO_MEMORY_DIR);
    const memoryNames = yield* fileSystem.readDirectory(memoryDir).pipe(
      Effect.map((entries) =>
        entries
          .filter((name) => !name.startsWith(".") && /\.(md|markdown|txt)$/i.test(name))
          .toSorted()
          .slice(0, MAX_STUDIO_MEMORY_FILES),
      ),
      Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
    );
    const memoryFiles: Array<StudioMemoryEntry> = [];
    let remainingMemoryChars = MAX_STUDIO_MEMORY_CHARS;
    for (const name of memoryNames) {
      if (remainingMemoryChars <= 0) break;
      const raw = yield* fileSystem
        .readFileString(path.join(memoryDir, name))
        .pipe(Effect.orElseSucceed(() => ""));
      const trimmed = raw.trim();
      if (trimmed.length === 0) continue;
      const content =
        trimmed.length > remainingMemoryChars
          ? `${trimmed.slice(0, remainingMemoryChars)}\n[truncated]`
          : trimmed;
      remainingMemoryChars -= content.length;
      memoryFiles.push({ name, content });
    }

    const filesDir = path.join(workspaceRoot, STUDIO_FILES_DIR);
    const contextFiles = yield* fileSystem.readDirectory(filesDir).pipe(
      Effect.map((entries) =>
        entries
          .filter((name) => !name.startsWith("."))
          .toSorted()
          .slice(0, MAX_STUDIO_CONTEXT_FILES),
      ),
      Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
    );

    return { instructions, memoryFiles, contextFiles } as const;
  },
);

export const studioFolderRoot = (baseDir: string, path: Path.Path) =>
  path.resolve(baseDir, "studios");

export function buildStudioTurnInstructions(input: StudioTurnContextInput): string {
  const parts: string[] = [];
  const filesLocation =
    input.studioWorkspaceRoot !== undefined
      ? `${input.studioWorkspaceRoot}/${STUDIO_FILES_DIR}/`
      : `${STUDIO_FILES_DIR}/`;
  const memoryLocation =
    input.studioWorkspaceRoot !== undefined
      ? `${input.studioWorkspaceRoot}/${STUDIO_MEMORY_DIR}/`
      : `${STUDIO_MEMORY_DIR}/`;

  if (input.isMainChat) {
    parts.push(
      `## Cue Studio: ${input.studioTitle}\n\n` +
        "You are the main coordinator chat for this Studio. Answer quick questions directly. " +
        "For larger or multi-part work, split independent tasks into parallel threads with `delegate_task` so work progresses side by side. " +
        'For code edits in a linked project listed below, pass `target: { projectId: "<id>" }` with `isolation: "worktree"` so each thread works in its own git worktree while staying tracked in this Studio. ' +
        "Before starting new threads, check existing Studio threads below and inspect or steer them with `t3_thread_read` / `t3_thread_send` rather than duplicating work. " +
        `Record durable preferences, project decisions, and recurring constraints as concise markdown files in \`${memoryLocation}\` so future threads inherit them automatically. ` +
        `Save deliverables and shared notes in \`${filesLocation}\` so they appear in the Context tab, ` +
        "and post concise roll-up updates when threads finish or need a decision from the user.",
    );
  } else {
    parts.push(
      `## Cue Studio: ${input.studioTitle}\n\n` +
        `This thread belongs to the Studio "${input.studioTitle}". Follow the Studio instructions and memory below. ` +
        `Save shared deliverables in \`${filesLocation}\` and record durable learnings or decisions in \`${memoryLocation}\` when appropriate.`,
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

  const memoryFiles = input.memoryFiles ?? [];
  if (memoryFiles.length > 0) {
    const memoryBody = memoryFiles
      .map((entry) => `#### ${entry.name}\n\n${entry.content}`)
      .join("\n\n");
    parts.push(`### Studio memory (\`${memoryLocation}\`)\n\n${memoryBody}`);
  }

  const linkedProjects = input.linkedProjects ?? [];
  if (linkedProjects.length > 0) {
    const projectLines = linkedProjects.map(
      (project) =>
        `- ${project.title} (projectId: \`${project.id}\`, path: \`${project.workspaceRoot}\`)`,
    );
    parts.push(`### Linked projects\n\n${projectLines.join("\n")}`);
  }

  const trackedFolders = input.trackedFolders ?? [];
  if (trackedFolders.length > 0) {
    const folderLines = trackedFolders.map((folder) => `- ${folder.name} (\`${folder.path}\`)`);
    parts.push(`### Local folders\n\n${folderLines.join("\n")}`);
  }

  const contextFiles = input.contextFiles ?? [];
  if (contextFiles.length > 0) {
    const fileLines = contextFiles.map((name) => `- \`${STUDIO_FILES_DIR}/${name}\``);
    parts.push(`### Studio files (\`${filesLocation}\`)\n\n${fileLines.join("\n")}`);
  }

  const threads = input.threads ?? [];
  if (input.isMainChat && threads.length > 0) {
    const threadLines = threads.map(
      (thread) =>
        `- [${thread.status}] ${thread.title} (threadId: \`${thread.id}\`${thread.projectTitle ? `, project: ${thread.projectTitle}` : ""})`,
    );
    parts.push(`### Studio threads\n\n${threadLines.join("\n")}`);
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
        yield* fileSystem
          .makeDirectory(path.join(candidate, STUDIO_MEMORY_DIR), { recursive: true })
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
