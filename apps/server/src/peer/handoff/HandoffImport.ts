import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
  type Project,
  WorkspaceRevisionId,
  WorkspaceRootId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import { deletePendingAttachment } from "../../assets/AttachmentUpload.ts";
import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import type * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { resolveWorktreesDirectory } from "../../worktreesDirectory.ts";
import * as WorkspaceRepositoryResolver from "../../workspace/WorkspaceRepositoryResolver.ts";
import * as HandoffGit from "./HandoffGit.ts";

/**
 * The checkout a handed-off thread works in here: its bundle, uploaded as a
 * pending attachment, applied in a new worktree of the project. The upload is
 * spent either way; the worktree and branch are undone if the import fails.
 */
export class HandoffImport extends Context.Service<
  HandoffImport,
  {
    readonly applyBundle: (input: {
      readonly project: Project;
      readonly handoffId: string;
      readonly uploadOwner: string;
      /** True when the move arrived over a non-full-access peer link. */
      readonly fenced: boolean;
      readonly bundle: NonNullable<OrchestratorMcpThreadImportInput["bundle"]>;
      readonly subagentBranches?: OrchestratorMcpThreadImportInput["subagentBranches"];
    }) => Effect.Effect<ThreadImportService.ImportedWorkspace, OrchestratorMcpFailure>;
  }
>()("t3/peer/handoff/HandoffImport") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* HandoffGit.HandoffGit;
  const resolver = yield* WorkspaceRepositoryResolver.WorkspaceRepositoryResolver;
  const uploadOwners = yield* PendingUploadOwners.PendingUploadOwners;

  const applyBundle: HandoffImport["Service"]["applyBundle"] = Effect.fn(
    "HandoffImport.applyBundle",
  )(function* (input) {
    if (parseThreadSegmentFromAttachmentId(input.bundle.attachmentId) !== "pending") {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The bundle must be a pending upload from t3_attachment_prepare_upload.",
      });
    }
    if (!uploadOwners.owns(input.bundle.attachmentId, input.uploadOwner)) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Only the caller that prepared a pending upload can import it.",
      });
    }
    const bundlePath = resolveAttachmentPathById({
      attachmentsDir: config.attachmentsDir,
      attachmentId: input.bundle.attachmentId,
    });
    if (bundlePath === null) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The bundle upload was not found. Upload it again.",
      });
    }
    const cleanupPendingUpload = deletePendingAttachment(input.bundle.attachmentId).pipe(
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.ignore,
      Effect.andThen(uploadOwners.forget(input.bundle.attachmentId)),
    );
    const currentSettings = yield* settings.getSettings.pipe(
      Effect.mapError(
        () =>
          // oxlint-disable-next-line t3code/require-error-cause -- MCP wire failure with no cause field; the settings read error is not shown to the agent
          new OrchestratorMcpFailure({
            // Known pre-import failure: let the source thread fail cleanly instead of retrying forever.
            code: "invalid_request",
            message: "Could not read server settings for this project. Try moving again.",
          }),
      ),
      // The upload is spent either way, even when settings cannot be read.
      Effect.onError(() => cleanupPendingUpload),
    );
    const worktreesSetting = currentSettings.worktreesDirectory;
    const submodules = resolveProjectSettings(currentSettings, input.project.id).settings
      .worktreeSubmodules;
    const parent = resolveWorktreesDirectory(
      worktreesSetting,
      config.worktreesDir,
      path,
      yield* HostProcess.HomeDirectory,
    );
    if (parent === null) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "This environment's worktree location is not usable. Fix it in Settings → Storage.",
      });
    }
    const repoRoot = input.project.workspaceRoot;
    // Thread worktree paths are stored trimmed, so the folder must not end in whitespace the branch
    // keeps. A branch like "\u00a0.\u00a0" trims to ".", which would name the parent itself.
    const trimmed = (input.bundle.branch ?? "").replace(/\//g, "-").trim();
    const name = trimmed === "" || trimmed === "." ? `handoff-${input.handoffId}` : trimmed;
    const preferred = path.join(parent, path.basename(repoRoot), name);
    // An earlier move of the same branch may still have its checkout there.
    const worktreePath = (yield* fileSystem
      .exists(preferred)
      .pipe(Effect.orElseSucceed(() => true)))
      ? `${preferred}-${input.handoffId.slice(0, 8)}`
      : preferred;
    const applied = yield* git
      .apply({
        repoRoot,
        worktreePath,
        handoffId: input.handoffId,
        bundlePath,
        branch: input.bundle.branch,
        tip: input.bundle.tip,
        snapshot: input.bundle.snapshot,
        submodules,
        fenced: input.fenced,
        extras: input.subagentBranches,
        ...(input.bundle.projectSubpath === undefined
          ? {}
          : { projectSubpath: input.bundle.projectSubpath }),
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              // Git setup failures occur before the imported thread is written.
              code: "invalid_request",
              message: error.message,
            }),
        ),
        Effect.ensuring(cleanupPendingUpload),
      );
    const result: ThreadImportService.ImportedWorkspace = {
      worktreePath: applied.projectPath,
      branch: applied.branch,
      undo: applied.undo,
    };
    if (applied.projectPath === worktreePath) return result;
    return yield* Effect.gen(function* () {
      const config = input.project.workspaceConfig;
      const rootId = config?.primaryRootId ?? WorkspaceRootId.make(input.project.id);
      const root = config?.roots.find((candidate) => candidate.id === rootId);
      const resolved = yield* resolver.resolve({
        primaryRootId: rootId,
        roots: [
          {
            id: rootId,
            alias: root?.alias ?? "main",
            description: root?.description ?? "",
            accessIntent: root?.accessIntent ?? "write",
            defaultSelected: true,
            sourcePath: applied.projectPath,
          },
        ],
      });
      return {
        ...result,
        workspace: {
          id: WorkspaceRevisionId.make(`handoff:${input.handoffId}`),
          projectId: input.project.id,
          sourceProjectVersion: config?.version ?? 0,
          previousRevisionId: null,
          primaryRootId: rootId,
          mode: "isolated" as const,
          resources: resolved.resources.map((resource) => ({
            ...resource,
            ownership: "managed" as const,
          })),
          bindings: resolved.bindings.map((binding) => ({
            ...binding,
            sourcePathAtBind: repoRoot,
            launchBranch: applied.branch,
          })),
          createdAt: DateTime.formatIso(yield* DateTime.now),
        },
      } satisfies ThreadImportService.ImportedWorkspace;
    }).pipe(
      Effect.onError(() => applied.undo),
      Effect.mapError(
        (error) => new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
      ),
    );
  });

  return HandoffImport.of({ applyBundle });
});

export const layer = Layer.effect(HandoffImport, make).pipe(
  Layer.provide(PendingUploadOwners.layer),
);
