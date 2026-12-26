import { msg } from "gt-i18n";
import { type MarkedText, markedTextEnglish } from "../errors/translatable.ts";
import { type EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { type ProjectReadFileResult, ProjectWriteFileError } from "@t3tools/contracts/project";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  type EnvironmentRpcInput,
  type EnvironmentRpcSuccess,
  currentSession,
  request,
  requestInSession,
} from "../rpc/client.ts";
import type { EnvironmentProject } from "./models.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentCommand,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";
import { createProject, deleteProject, updateProject } from "../operations/commands.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createFileMetadataAtoms } from "./fileMetadata.ts";
import { normalizeProjectPathForComparison, resolveWorkspaceFilePath } from "@t3tools/shared/path";

export type {
  CreateProjectInput,
  DeleteProjectInput,
  UpdateProjectInput,
} from "../operations/commands.ts";

export type OptimisticProjectFile = {
  readonly data: ProjectReadFileResult;
} & (
  | {
      readonly saved: false;
      /**
       * Revisions of the texts a save may replace: what the person saw before the edit, and what a
       * save that got no answer may have left. Null is the person's decision to replace anything.
       */
      readonly replaces: ReadonlyArray<string> | null;
      /** The file has another text on disk, so only a save that the person decided on goes out. */
      readonly changedOnDisk: boolean;
    }
  | {
      readonly saved: true;
      /** Only this query's next successful answer can replace the saved contents. */
      readonly confirmingQuery: Atom.Atom<unknown>;
    }
);

export interface OptimisticProjectFileTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
}

function optimisticProjectFileKey(target: OptimisticProjectFileTarget): string {
  return JSON.stringify([target.environmentId, target.cwd, target.relativePath]);
}

function writtenFilePaths(
  input: EnvironmentRpcInput<typeof WS_METHODS.projectsWriteFile>,
  result: EnvironmentRpcSuccess<typeof WS_METHODS.projectsWriteFile>,
) {
  return new Set(
    [result.relativePath, input.relativePath].map((path) =>
      resolveWorkspaceFilePath(path, input.cwd),
    ),
  );
}

export class ScratchProjectNotLoadedError extends Schema.TaggedError<ScratchProjectNotLoadedError>()(
  "ScratchProjectNotLoadedError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg("The folder for threads without a project has not reached this device yet. Try again."),
    ];
  }
}

const isProjectWriteFileError = Schema.is(ProjectWriteFileError);

class ProjectFileCreateUnsupportedError extends Schema.TaggedError<ProjectFileCreateUnsupportedError>()(
  "ProjectFileCreateUnsupportedError",
  { relativePath: Schema.String },
) {
  override get message(): string {
    return `The server cannot create '${this.relativePath}' without replacing a file already there.`;
  }
}
const isProjectFileCreateUnsupportedError = Schema.is(ProjectFileCreateUnsupportedError);

/** What a person confirms before a refused `createOnly` write is sent again without it, as `msg()` text. */
export function projectFileReplaceWarning(error: unknown): string | null {
  if (isProjectWriteFileError(error) && error.failure === "already_exists")
    return msg("The workspace already has a file at this path. Its contents will be lost.");
  if (isProjectFileCreateUnsupportedError(error))
    return msg(
      "This server is too old to check for a file at this path. If there is one, its contents will be lost.",
    );
  return null;
}

const FILE_CACHE_IDLE_TTL_MS = 5 * 60_000;

// Kept alive so a swept node does not reset the count and fake a refresh. Only directories a
// diff preview has read are ever created.
const fileWriteRevisions = Atom.family((_key: string) => Atom.make(0).pipe(Atom.keepAlive));
export const projectFileWriteRevision = (environmentId: EnvironmentId, cwd: string) =>
  fileWriteRevisions(JSON.stringify([environmentId, normalizeProjectPathForComparison(cwd)]));

export function createProjectEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | SecureRandom.SecureRandom | R, E>,
  options: {
    readonly projectAtom: (ref: ScopedProjectRef) => Atom.Atom<EnvironmentProject | null>;
  },
) {
  const fileMetadata = createFileMetadataAtoms(runtime);
  const projectScheduler = createAtomCommandScheduler();
  const fileScheduler = createAtomCommandScheduler();
  const optimisticFileFamily = Atom.family((key: string) =>
    Atom.make<OptimisticProjectFile | null>(null).pipe(
      // A saved overlay outlives a closed preview as long as the stale read it covers.
      Atom.setIdleTTL(FILE_CACHE_IDLE_TTL_MS),
      Atom.withLabel(`environment-data:projects:optimistic-file:${key}`),
    ),
  );
  const readFile = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:projects:read-file",
    tag: WS_METHODS.projectsReadFile,
    // A file can change outside this client, so reopening it reads it again. The idle TTL only
    // keeps the last contents on screen while that read runs.
    staleTimeMs: 0,
    idleTtlMs: FILE_CACHE_IDLE_TTL_MS,
    onAnswer: (target, _value, registry): Effect.Effect<void> =>
      Effect.sync(() => {
        const atom = optimisticFileFamily(
          optimisticProjectFileKey({ environmentId: target.environmentId, ...target.input }),
        );
        const overlay = registry.get(atom);
        if (overlay?.saved && overlay.confirmingQuery === readFile(target))
          registry.set(atom, null);
      }),
    execute: (input) =>
      fileMetadata.seedAfterRead(request(WS_METHODS.projectsReadFile, input), (result, isCurrent) =>
        result.exists === false
          ? Effect.void
          : fileMetadata.rememberFile(input.cwd, result, isCurrent),
      ),
  });
  const projectConcurrency = {
    mode: "serial" as const,
    key: ({ environmentId, input }: { environmentId: string; input: { projectId: string } }) =>
      JSON.stringify([environmentId, input.projectId]),
  };
  return {
    fileMetadata: fileMetadata.metadata,
    fileMetadataThread: fileMetadata.retainThread,
    invalidateFileMetadata: createEnvironmentCommand(runtime, {
      label: "environment-data:filesystem:invalidate-metadata",
      execute: (input: { paths: ReadonlyArray<string> }, registry, environmentId) =>
        Effect.forEach([...new Set(input.paths)], (path) =>
          fileMetadata
            .invalidate(path)
            .pipe(
              Effect.tap(() =>
                Effect.sync(() => fileMetadata.refreshPath(environmentId, path, registry)),
              ),
            ),
        ),
    }),
    searchEntries: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:projects:search-entries",
      tag: WS_METHODS.projectsSearchEntries,
      staleTimeMs: 15_000,
      execute: (input) =>
        fileMetadata.seedAfterRead(
          request(WS_METHODS.projectsSearchEntries, input),
          (result, isCurrent) => fileMetadata.rememberEntries(input.cwd, result.entries, isCurrent),
        ),
    }),
    listEntries: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:projects:list-entries",
      tag: WS_METHODS.projectsListEntries,
      staleTimeMs: 30_000,
      idleTtlMs: 5 * 60_000,
      execute: (input) =>
        fileMetadata.seedAfterRead(
          request(WS_METHODS.projectsListEntries, input),
          (result, isCurrent) => fileMetadata.rememberEntries(input.cwd, result.entries, isCurrent),
        ),
    }),
    listIgnoredFiles: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:projects:list-ignored-files",
      tag: WS_METHODS.projectsListIgnoredFiles,
      staleTimeMs: 15_000,
    }),
    readFile,
    optimisticFile: (target: OptimisticProjectFileTarget) =>
      optimisticFileFamily(optimisticProjectFileKey(target)),
    create: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:project:create",
      execute: createProject,
      scheduler: projectScheduler,
      concurrency: projectConcurrency,
    }),
    update: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:project:update",
      execute: updateProject,
      scheduler: projectScheduler,
      concurrency: projectConcurrency,
    }),
    delete: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:project:delete",
      execute: deleteProject,
      scheduler: projectScheduler,
      concurrency: projectConcurrency,
    }),
    // Finds or creates the environment's Scratch project and resolves once the
    // project is in the client store, since drafts key off its stored path.
    openScratch: createEnvironmentCommand(runtime, {
      label: "environment-data:projects:open-scratch",
      execute: (
        input: EnvironmentRpcInput<typeof WS_METHODS.projectsEnsureScratch>,
        registry,
        environmentId,
      ) =>
        request(WS_METHODS.projectsEnsureScratch, input).pipe(
          Effect.flatMap(({ projectId }) =>
            AtomRegistry.toStream(registry, options.projectAtom({ environmentId, projectId })).pipe(
              Stream.filter(Predicate.isNotNull),
              Stream.runHead,
              Effect.timeoutOption("10 seconds"),
              Effect.map(Option.flatten),
              Effect.flatMap(
                Option.match({
                  onSome: Effect.succeed,
                  onNone: () => Effect.fail(new ScratchProjectNotLoadedError({ projectId })),
                }),
              ),
            ),
          ),
        ),
      scheduler: projectScheduler,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
    createNew: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:create-new",
      tag: WS_METHODS.projectsCreateNew,
      scheduler: projectScheduler,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
    moveThreadWorkspace: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:threads:move-workspace",
      tag: WS_METHODS.threadsMoveWorkspace,
      scheduler: projectScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => `${environmentId}:${input.threadId}`,
      },
    }),
    createFromThread: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:create-from-thread",
      tag: WS_METHODS.projectsCreateFromThread,
      scheduler: projectScheduler,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
    writeFile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:write-file",
      tag: WS_METHODS.projectsWriteFile,
      scheduler: fileScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.cwd, input.relativePath]),
      },
      execute: Effect.fn("ProjectCommands.writeFile")(function* (
        input: EnvironmentRpcInput<typeof WS_METHODS.projectsWriteFile>,
      ) {
        const session = yield* currentSession();
        if (input.createOnly === true) {
          const { environment } = yield* session.initialConfig;
          if (environment.capabilities.projectFileCreateOnly !== true)
            return yield* new ProjectFileCreateUnsupportedError({
              relativePath: input.relativePath,
            });
        }
        const result = yield* requestInSession(session, WS_METHODS.projectsWriteFile, input);
        yield* Effect.forEach(writtenFilePaths(input, result), fileMetadata.invalidate);
        return result;
      }),
      onSuccess: ({ environmentId, input }, registry, result) =>
        Effect.sync(() => {
          // A diff can be rooted at a nested repository inside the editor's workspace.
          let directory = input.cwd;
          for (const segment of result.relativePath.split("/")) {
            const revision = projectFileWriteRevision(environmentId, directory);
            if (registry.getNodes().has(revision)) registry.update(revision, (count) => count + 1);
            directory = resolveWorkspaceFilePath(segment, directory);
          }
          for (const path of writtenFilePaths(input, result))
            fileMetadata.refreshPath(environmentId, path, registry);
        }),
    }),
  };
}
