import {
  OrchestratorMcpFailure,
  OrchestratorMcpImportedHistory,
  OrchestratorMcpNativeSessions,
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
import * as Schema from "effect/Schema";

import { deletePendingAttachment } from "../../assets/AttachmentUpload.ts";
import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ImportedHistory from "../../orchestration-v2/importedHistory.ts";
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
      readonly uploadOwner: string;
      readonly fenced: boolean;
      readonly bundle: NonNullable<OrchestratorMcpThreadImportInput["bundle"]>;
      readonly subagentBranches?: OrchestratorMcpThreadImportInput["subagentBranches"];
    }) => Effect.Effect<ThreadImportService.ImportedWorkspace, OrchestratorMcpFailure>;
    /** The moved thread's own history, from its uploaded file. The upload is spent either way. */
    readonly readHistory: (input: {
      readonly uploadOwner: string;
      readonly history: NonNullable<OrchestratorMcpThreadImportInput["history"]>;
    }) => Effect.Effect<ReadonlyArray<ImportedHistory.PortableTurnItem>, OrchestratorMcpFailure>;
    /** The providers' own sessions the thread ran in, from their uploaded file. Spent either way. */
    readonly readNativeSessions: (input: {
      readonly uploadOwner: string;
      readonly nativeSessions: NonNullable<OrchestratorMcpThreadImportInput["nativeSessions"]>;
    }) => Effect.Effect<OrchestratorMcpNativeSessions, OrchestratorMcpFailure>;
  }
>()("t3/peer/handoff/HandoffImport") {}

const decodeHistory = Schema.decodeEffect(Schema.fromJsonString(OrchestratorMcpImportedHistory));
const decodeNativeSessions = Schema.decodeEffect(
  Schema.fromJsonString(OrchestratorMcpNativeSessions),
);

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* HandoffGit.HandoffGit;
  const uploadOwners = yield* PendingUploadOwners.PendingUploadOwners;

  /** The path of the caller's own pending upload `attachmentId`, named `what` in refusals. */
  const pendingUpload = Effect.fn("HandoffImport.pendingUpload")(function* (
    attachmentId: string,
    uploadOwner: string,
    what: string,
  ) {
    if (parseThreadSegmentFromAttachmentId(attachmentId) !== "pending") {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `The ${what} must be a pending upload from t3_attachment_prepare_upload.`,
      });
    }
    if (!uploadOwners.owns(attachmentId, uploadOwner)) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Only the caller that prepared a pending upload can import it.",
      });
    }
    const uploadPath = resolveAttachmentPathById({
      attachmentsDir: config.attachmentsDir,
      attachmentId,
    });
    if (uploadPath === null) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `The ${what} upload was not found. Upload it again.`,
      });
    }
    return uploadPath;
  });

  const cleanupPendingUpload = (attachmentId: string) =>
    deletePendingAttachment(attachmentId).pipe(
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.ignore,
      Effect.andThen(uploadOwners.forget(attachmentId)),
    );

  const readHistory: HandoffImport["Service"]["readHistory"] = Effect.fn(
    "HandoffImport.readHistory",
  )(function* (input) {
    const historyPath = yield* pendingUpload(
      input.history.attachmentId,
      input.uploadOwner,
      "history",
    );
    return yield* fileSystem.readFileString(historyPath).pipe(
      Effect.flatMap(decodeHistory),
      Effect.map((history) => history.items.filter(ImportedHistory.isPortableTurnItem)),
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The thread's history could not be read. Move it again.",
          }),
      ),
      Effect.ensuring(cleanupPendingUpload(input.history.attachmentId)),
    );
  });

  const readNativeSessions: HandoffImport["Service"]["readNativeSessions"] = Effect.fn(
    "HandoffImport.readNativeSessions",
  )(function* (input) {
    const sessionsPath = yield* pendingUpload(
      input.nativeSessions.attachmentId,
      input.uploadOwner,
      "sessions",
    );
    return yield* fileSystem.readFileString(sessionsPath).pipe(
      Effect.flatMap(decodeNativeSessions),
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The thread's provider sessions could not be read. Move it again.",
          }),
      ),
      Effect.ensuring(cleanupPendingUpload(input.nativeSessions.attachmentId)),
    );
  });

  const applyBundle: HandoffImport["Service"]["applyBundle"] = Effect.fn(
    "HandoffImport.applyBundle",
  )(function* (input) {
    const bundlePath = yield* pendingUpload(input.bundle.attachmentId, input.uploadOwner, "bundle");
    return yield* Effect.gen(function* () {
      const currentSettings = yield* settings.getSettings.pipe(
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              // Known pre-import failure: let the source thread fail cleanly instead of retrying forever.
              code: "invalid_request",
              message: "Could not read server settings for this project. Try moving again.",
            }),
        ),
      );
      const worktreesSetting = currentSettings.worktreesDirectory;
      const submodules = resolveProjectSettings(currentSettings, input.projectId).settings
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
      return {
        worktreePath,
        branch: applied.branch,
        undo: applied.undo,
      } satisfies ThreadImportService.ImportedWorkspace;
    }).pipe(Effect.ensuring(cleanupPendingUpload(input.bundle.attachmentId)));
  });

  return HandoffImport.of({ applyBundle, readHistory, readNativeSessions });
});

export const layer = Layer.effect(HandoffImport, make).pipe(
  Layer.provide(PendingUploadOwners.layer),
);
