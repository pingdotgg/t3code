import { OrchestratorMcpFailure, type ProjectId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { deletePendingAttachment } from "../../assets/AttachmentUpload.ts";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import type * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { resolveWorktreesDirectory } from "../../worktreesDirectory.ts";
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
      readonly fenced: boolean;
      readonly bundle: {
        readonly attachmentId: string;
        readonly branch: string | null;
        readonly tip: string;
        readonly snapshot: string;
      };
    }) => Effect.Effect<ThreadImportService.ImportedWorkspace, OrchestratorMcpFailure>;
  }
>()("t3/peer/handoff/HandoffImport") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* HandoffGit.HandoffGit;

  const applyBundle: HandoffImport["Service"]["applyBundle"] = Effect.fn(
    "HandoffImport.applyBundle",
  )(function* (input) {
    if (parseThreadSegmentFromAttachmentId(input.bundle.attachmentId) !== "pending") {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The bundle must be a pending upload from t3_attachment_prepare_upload.",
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
    const currentSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    const worktreesSetting = currentSettings?.worktreesDirectory ?? "";
    const submodules =
      currentSettings === null
        ? null
        : resolveProjectSettings(currentSettings, input.projectId).settings.worktreeSubmodules;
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
    // Thread worktree paths are stored trimmed, so the folder must not end in whitespace the branch
    // keeps. A branch like "\u00a0.\u00a0" trims to ".", which would name the parent itself.
    const trimmed = (input.bundle.branch ?? "").replace(/\//g, "-").trim();
    const name = trimmed === "" || trimmed === "." ? `handoff-${input.handoffId}` : trimmed;
    const preferred = path.join(parent, path.basename(input.repoRoot), name);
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
        Effect.ensuring(
          deletePendingAttachment(input.bundle.attachmentId).pipe(
            Effect.provideService(ServerConfig.ServerConfig, config),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.ignore,
          ),
        ),
      );
    return {
      worktreePath,
      branch: applied.branch,
      undo: applied.undo,
    } satisfies ThreadImportService.ImportedWorkspace;
  });

  return HandoffImport.of({ applyBundle });
});

export const layer = Layer.effect(HandoffImport, make);
