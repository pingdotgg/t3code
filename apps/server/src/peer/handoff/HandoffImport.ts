import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
  type ProjectId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { deletePendingAttachment } from "../../assets/AttachmentUpload.ts";
import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import type * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { isFilesystemRoot, resolveWorktreesDirectory } from "../../worktreesDirectory.ts";
import { makeWorktreeOwnership } from "../../worktreeOwnership.ts";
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
      readonly projectId: ProjectId;
      readonly repoRoot: string;
      readonly handoffId: string;
      readonly uploadOwner: string;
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
  const uploadOwners = yield* PendingUploadOwners.PendingUploadOwners;
  const worktreeOwnership = yield* makeWorktreeOwnership;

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
    return yield* Effect.gen(function* () {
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
      );
      const projectDirectory =
        currentSettings.projectSettingsOverrides[input.projectId]?.worktreesDirectory;
      const worktreesSetting = projectDirectory || currentSettings.worktreesDirectory;
      const submodules = resolveProjectSettings(currentSettings, input.projectId).settings
        .worktreeSubmodules;
      const parent = resolveWorktreesDirectory(
        worktreesSetting,
        config.worktreesDir,
        path,
        yield* HostProcess.HomeDirectory,
      );
      const physicalParent =
        parent !== null && projectDirectory
          ? yield* fileSystem.realPath(parent).pipe(Effect.orElseSucceed(() => parent))
          : parent;
      if (parent === null || (physicalParent !== null && isFilesystemRoot(physicalParent, path))) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: projectDirectory
            ? "This project's worktree location is not usable. Fix it in Settings → Worktrees."
            : "This environment's worktree location is not usable. Fix it in Settings → Worktrees.",
        });
      }
      // Thread worktree paths are stored trimmed, so the folder must not end in whitespace the branch
      // keeps. A branch like "\u00a0.\u00a0" trims to ".", which would name the parent itself.
      const trimmed = (input.bundle.branch ?? "").replace(/\//g, "-").trim();
      const name = trimmed === "" || trimmed === "." ? `handoff-${input.handoffId}` : trimmed;
      const preferred = projectDirectory
        ? path.join(parent, name)
        : path.join(parent, path.basename(input.repoRoot), name);
      // An earlier move of the same branch may still have its checkout there.
      const worktreePath = (yield* fileSystem
        .exists(preferred)
        .pipe(Effect.orElseSucceed(() => true)))
        ? `${preferred}-${input.handoffId.slice(0, 8)}`
        : preferred;
      const applied = yield* git
        .apply({
          repoRoot: input.repoRoot,
          worktreePath,
          handoffId: input.handoffId,
          bundlePath,
          branch: input.bundle.branch,
          tip: input.bundle.tip,
          snapshot: input.bundle.snapshot,
          submodules,
          fenced: input.fenced,
          extras: input.subagentBranches,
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
        );
      if (projectDirectory) {
        yield* worktreeOwnership.recordCheckout(worktreePath).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("could not record worktree ownership", { worktreePath, cause }).pipe(
              Effect.andThen(applied.undo.pipe(Effect.ignore)),
              Effect.andThen(worktreeOwnership.forget(worktreePath).pipe(Effect.ignore)),
              Effect.andThen(
                Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message:
                      "Could not record worktree ownership for the imported checkout. Try moving again.",
                  }),
                ),
              ),
            ),
          ),
        );
      }
      return {
        worktreePath,
        branch: applied.branch,
        undo: projectDirectory
          ? applied.undo.pipe(
              Effect.andThen(worktreeOwnership.forget(worktreePath).pipe(Effect.ignore)),
            )
          : applied.undo,
      } satisfies ThreadImportService.ImportedWorkspace;
    }).pipe(Effect.ensuring(cleanupPendingUpload));
  });

  return HandoffImport.of({ applyBundle });
});

export const layer = Layer.effect(HandoffImport, make).pipe(
  Layer.provide(PendingUploadOwners.layer),
);
