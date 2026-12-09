import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- win32 path semantics must apply deterministically even when tests run off Windows.
import * as NodePath from "node:path";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { isWithinRoot } from "../../workspace/KnownWorkspaces.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import * as PolicyCheckpoint from "../policy/PolicyCheckpoint.ts";
import * as VanatorStore from "../policy/VanatorStore.ts";
import * as NativeTrasher from "./NativeTrasher.ts";

export const FilesTrashErrorCode = Schema.Literals([
  "unsupported_platform",
  "capability_denied",
  "parent_not_active",
  "invalid_path",
  "policy_denied",
  "checkpoint_failed",
  "recycle_bin_unavailable",
  "trash_failed",
]);
export type FilesTrashErrorCode = typeof FilesTrashErrorCode.Type;

export class FilesTrashError extends Schema.TaggedError<FilesTrashError>()("FilesTrashError", {
  code: FilesTrashErrorCode,
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

export interface FilesTrashInput {
  readonly paths: ReadonlyArray<string>;
}

export interface FilesTrashResult {
  readonly trashed: ReadonlyArray<string>;
  readonly approved: boolean;
}

export class FilesTrashActions extends Context.Service<
  FilesTrashActions,
  {
    readonly trash: (
      scope: McpInvocationContext.McpInvocationScope,
      input: FilesTrashInput,
    ) => Effect.Effect<FilesTrashResult, FilesTrashError>;
  }
>()("t3/vanator/files/FilesTrashActions") {}

const WIN32_DRIVE_ABSOLUTE_RE = /^[a-zA-Z]:[/\\]/;
const WIN32_DRIVE_RELATIVE_RE = /^[a-zA-Z]:(?![/\\])/;
const WILDCARD_RE = /[*?]/;
const WIN32_PATH = NodePath.win32 as unknown as Path.Path;

const isWithinWin32Root = (candidate: string, root: string): boolean =>
  isWithinRoot(WIN32_PATH, candidate.toLowerCase(), root.toLowerCase());

const isWin32FilesystemRoot = (resolved: string): boolean =>
  NodePath.win32.dirname(resolved).toLowerCase() === resolved.toLowerCase();

export const requireFilesTrashCapability = (
  scope: McpInvocationContext.McpInvocationScope,
): Effect.Effect<McpInvocationContext.McpThreadInvocationScope, FilesTrashError> => {
  if (scope.thread === undefined || !scope.capabilities.has("files-trash")) {
    return Effect.fail(
      new FilesTrashError({
        code: "capability_denied",
        reason:
          "files_trash is unavailable for this session. It requires an agent thread running on Windows.",
      }),
    );
  }
  return Effect.succeed(scope as McpInvocationContext.McpThreadInvocationScope);
};

interface ValidatedPath {
  readonly normalized: string;
  readonly real: string;
  readonly insideWorkspace: boolean;
}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
  const checkpoint = yield* PolicyCheckpoint.PolicyCheckpoint;
  const store = yield* VanatorStore.VanatorStore;
  const nativeTrasher = yield* NativeTrasher.NativeTrasher;

  const resolveRealPath = (target: string): Effect.Effect<string> =>
    fileSystem.realPath(target).pipe(
      Effect.map((real) => NodePath.win32.resolve(real)),
      Effect.catch(() => {
        const parent = NodePath.win32.dirname(target);
        if (parent === target) return Effect.succeed(target);
        return fileSystem.realPath(parent).pipe(
          Effect.map((realParent) =>
            NodePath.win32.resolve(
              NodePath.win32.join(realParent, NodePath.win32.basename(target)),
            ),
          ),
          Effect.orElseSucceed(() => target),
        );
      }),
    );

  const pathExists = (target: string): Effect.Effect<boolean> =>
    fileSystem.exists(target).pipe(
      Effect.flatMap((exists) =>
        exists
          ? Effect.succeed(true)
          : fileSystem.readLink(target).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            ),
      ),
      Effect.orElseSucceed(() => false),
    );

  const resolveThreadRoots = Effect.fn("FilesTrashActions.resolveThreadRoots")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
  ) {
    const shell = yield* threadManagement
      .getThreadShell(scope.thread.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null) return [] as ReadonlyArray<string>;

    const primaryRoot =
      shell.worktreePath ??
      Option.getOrUndefined(
        yield* projects.getById(shell.projectId).pipe(Effect.orElseSucceed(() => Option.none())),
      )?.workspaceRoot;

    const extraRoots = (yield* workspaceFolders
      .forThread({ projectId: shell.projectId, worktreePath: shell.worktreePath })
      .pipe(Effect.orElseSucceed(() => ({ folders: [], extraRoots: [] })))).extraRoots;

    const rawRoots = [
      ...(primaryRoot && primaryRoot.trim().length > 0 ? [primaryRoot] : []),
      ...extraRoots.filter((entry) => entry.trim().length > 0),
    ];

    const resolved = new Map<string, string>();
    for (const raw of rawRoots) {
      if (!WIN32_DRIVE_ABSOLUTE_RE.test(raw)) continue;
      const lexical = NodePath.win32.resolve(raw);
      if (!isWin32FilesystemRoot(lexical)) {
        resolved.set(lexical.toLowerCase(), lexical);
      }
      const real = yield* resolveRealPath(lexical);
      if (!isWin32FilesystemRoot(real)) {
        resolved.set(real.toLowerCase(), real);
      }
    }
    return [...resolved.values()];
  });

  // Internal helper called inside FilesTrashActions.trash's span.
  const resolveHomeCandidates = Effect.fnUntraced(function* () {
    const rawHome = yield* HostProcess.HomeDirectory;
    const homeCandidates: Array<string> = [];
    if (WIN32_DRIVE_ABSOLUTE_RE.test(rawHome)) {
      const lexicalHome = NodePath.win32.resolve(rawHome);
      homeCandidates.push(lexicalHome);
      const realHome = yield* resolveRealPath(lexicalHome);
      if (realHome.toLowerCase() !== lexicalHome.toLowerCase()) {
        homeCandidates.push(realHome);
      }
    }
    return homeCandidates;
  });

  const checkProtectedPath = (
    normalized: string,
    real: string,
    homeCandidates: ReadonlyArray<string>,
    threadRoots: ReadonlyArray<string>,
  ): FilesTrashError | undefined => {
    if (isNetworkPath(real)) {
      return new FilesTrashError({
        code: "invalid_path",
        reason: `Network/UNC paths cannot be sent to the Recycle Bin: "${normalized}".`,
      });
    }
    const variants =
      real.toLowerCase() === normalized.toLowerCase() ? [normalized] : [normalized, real];
    for (const candidate of variants) {
      if (isWin32FilesystemRoot(candidate)) {
        return new FilesTrashError({
          code: "invalid_path",
          reason: `Refusing to trash drive or filesystem root: "${normalized}".`,
        });
      }
      if (homeCandidates.some((home) => isWithinWin32Root(home, candidate))) {
        return new FilesTrashError({
          code: "invalid_path",
          reason: `Refusing to trash the user home directory or an ancestor of it: "${normalized}".`,
        });
      }
      if (threadRoots.some((root) => isWithinWin32Root(root, candidate))) {
        return new FilesTrashError({
          code: "invalid_path",
          reason: `Refusing to trash a thread workspace root or an ancestor of it: "${normalized}".`,
        });
      }
    }
    return undefined;
  };

  const isInsideWorkspace = (
    normalized: string,
    real: string,
    threadRoots: ReadonlyArray<string>,
  ): boolean => {
    if (threadRoots.length === 0) return false;
    const variants =
      real.toLowerCase() === normalized.toLowerCase() ? [normalized] : [normalized, real];
    return variants.every((candidate) =>
      threadRoots.some((root) => isWithinWin32Root(candidate, root)),
    );
  };

  const trash: FilesTrashActions["Service"]["trash"] = Effect.fn("FilesTrashActions.trash")(
    function* (rawScope, input) {
      const scope = yield* requireFilesTrashCapability(rawScope);
      const platform = yield* HostProcess.Platform;
      if (platform !== "win32") {
        return yield* new FilesTrashError({
          code: "unsupported_platform",
          reason: "Moving files to the Recycle Bin via files_trash is only supported on Windows.",
        });
      }

      if (input.paths.length === 0) {
        return yield* new FilesTrashError({
          code: "invalid_path",
          reason: "At least one absolute path is required.",
        });
      }

      const homeCandidates = yield* resolveHomeCandidates();
      const threadRoots = yield* resolveThreadRoots(scope);
      const seen = new Set<string>();
      const validated: Array<ValidatedPath> = [];

      for (const rawPath of input.paths) {
        if (rawPath.length === 0 || rawPath.trim().length === 0) {
          return yield* new FilesTrashError({
            code: "invalid_path",
            reason: "Paths must be non-empty absolute paths.",
          });
        }
        if (rawPath.includes("\0")) {
          return yield* new FilesTrashError({
            code: "invalid_path",
            reason: "Paths must not contain NUL bytes.",
          });
        }
        if (WILDCARD_RE.test(rawPath)) {
          return yield* new FilesTrashError({
            code: "invalid_path",
            reason: `Wildcards are not allowed in files_trash: "${rawPath}". Pass explicit literal paths.`,
          });
        }
        if (isNetworkPath(rawPath)) {
          return yield* new FilesTrashError({
            code: "invalid_path",
            reason: `Network/UNC paths cannot be sent to the Recycle Bin: "${rawPath}".`,
          });
        }
        if (WIN32_DRIVE_RELATIVE_RE.test(rawPath) || !WIN32_DRIVE_ABSOLUTE_RE.test(rawPath)) {
          return yield* new FilesTrashError({
            code: "invalid_path",
            reason: `Path must be a full Windows absolute path (e.g. C:\\path\\to\\file): "${rawPath}".`,
          });
        }

        const normalized = NodePath.win32.resolve(rawPath);
        const dedupeKey = normalized.toLowerCase();
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        if (isWin32FilesystemRoot(normalized)) {
          return yield* new FilesTrashError({
            code: "invalid_path",
            reason: `Refusing to trash drive or filesystem root: "${normalized}".`,
          });
        }

        if (!(yield* pathExists(normalized))) {
          return yield* new FilesTrashError({
            code: "invalid_path",
            reason: `Path does not exist: "${normalized}".`,
          });
        }

        const real = yield* resolveRealPath(normalized);
        const violation = checkProtectedPath(normalized, real, homeCandidates, threadRoots);
        if (violation !== undefined) {
          return yield* violation;
        }

        validated.push({
          normalized,
          real,
          insideWorkspace: isInsideWorkspace(normalized, real, threadRoots),
        });
      }

      const normalizedPaths = validated.map((entry) => entry.normalized);
      const outsidePaths = validated
        .filter((entry) => !entry.insideWorkspace)
        .map((entry) => entry.normalized);
      const insidePaths = validated
        .filter((entry) => entry.insideWorkspace)
        .map((entry) => entry.normalized);

      if (outsidePaths.length > 0) {
        const parent = yield* threadManagement
          .getThreadRecords(scope.thread.threadId, ["runs"])
          .pipe(
            Effect.mapError(
              () =>
                new FilesTrashError({
                  code: "parent_not_active",
                  reason: "Could not read the active run for this thread.",
                }),
            ),
          );
        const activeRun = ThreadManagementService.latestActiveRun(parent);
        if (
          activeRun === undefined ||
          activeRun.rootNodeId === null ||
          activeRun.providerInstanceId !== scope.thread.providerInstanceId
        ) {
          return yield* new FilesTrashError({
            code: "parent_not_active",
            reason:
              "Moving files outside the workspace to the Recycle Bin requires an active run owned by this MCP provider session.",
          });
        }

        // PolicyCheckpoint reads args.paths for the card summary and hashes the full args object
        // for the audit log, so passing insidePaths keeps card text outside-only while auditing all.
        const authArgs: Record<string, unknown> =
          insidePaths.length > 0 ? { paths: outsidePaths, insidePaths } : { paths: outsidePaths };

        const auth = yield* checkpoint
          .authorize({
            threadId: scope.thread.threadId,
            runId: activeRun.id,
            nodeId: activeRun.rootNodeId,
            providerInstanceId: scope.thread.providerInstanceId,
            tool: "files_trash",
            args: authArgs,
            forceAsk: {
              floorRule: "files_trash_outside_workspace",
              reason: "Moving files outside the workspace to the Recycle Bin requires approval.",
            },
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new FilesTrashError({
                  code: "checkpoint_failed",
                  reason: error.message,
                }),
            ),
          );

        if (!auth.allowed) {
          return yield* new FilesTrashError({
            code: "policy_denied",
            reason: auth.reason,
          });
        }

        // Re-resolve and re-check every target after approval so a junction swap during the wait
        // cannot retarget the delete.
        const currentHomeCandidates = yield* resolveHomeCandidates();
        const currentThreadRoots = yield* resolveThreadRoots(scope);
        for (const entry of validated) {
          if (!(yield* pathExists(entry.normalized))) {
            return yield* new FilesTrashError({
              code: "invalid_path",
              reason: `Path no longer exists after authorization: "${entry.normalized}". Nothing was deleted.`,
            });
          }
          const currentReal = yield* resolveRealPath(entry.normalized);
          if (currentReal.toLowerCase() !== entry.real.toLowerCase()) {
            return yield* new FilesTrashError({
              code: "invalid_path",
              reason: `Path target changed after authorization (was "${entry.real}", now "${currentReal}"): "${entry.normalized}". Nothing was deleted.`,
            });
          }
          const violation = checkProtectedPath(
            entry.normalized,
            currentReal,
            currentHomeCandidates,
            currentThreadRoots,
          );
          if (violation !== undefined) {
            return yield* violation;
          }
          if (
            entry.insideWorkspace &&
            !isInsideWorkspace(entry.normalized, currentReal, currentThreadRoots)
          ) {
            return yield* new FilesTrashError({
              code: "invalid_path",
              reason: `Path is no longer inside the workspace after authorization: "${entry.normalized}". Nothing was deleted.`,
            });
          }
        }
      } else {
        yield* store
          .appendAction({
            threadId: scope.thread.threadId,
            providerInstanceId: scope.thread.providerInstanceId,
            tool: "files_trash",
            mode: null,
            riskClass: "act",
            args: { paths: normalizedPaths },
            targetProcess: null,
            decision: "allow",
            floorRule: null,
            approver: "policy",
            outcome: "allowed",
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new FilesTrashError({
                  code: "checkpoint_failed",
                  reason: error.message,
                }),
            ),
          );
      }

      yield* nativeTrasher
        .trash(normalizedPaths, { driveCheckPaths: validated.map((entry) => entry.real) })
        .pipe(
          Effect.mapError(
            (error) =>
              new FilesTrashError({
                code:
                  error.code === "unsupported_platform"
                    ? "unsupported_platform"
                    : error.code === "recycle_bin_unavailable"
                      ? "recycle_bin_unavailable"
                      : "trash_failed",
                reason: error.reason,
              }),
          ),
        );

      return {
        trashed: normalizedPaths,
        approved: outsidePaths.length > 0,
      };
    },
  );

  return FilesTrashActions.of({ trash });
});

export const layer = Layer.effect(FilesTrashActions, make);
