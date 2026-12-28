import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadHandoffScratchFolder } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
} from "@t3tools/contracts/orchestratorMcp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { deletePendingAttachment } from "../../assets/AttachmentUpload.ts";
import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import type * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { resolveWorktreesDirectory } from "../../worktreesDirectory.ts";
import * as HandoffGit from "./HandoffGit.ts";

export const UPLOAD_OWNER_REFUSAL = "Only the caller that prepared a pending upload can import it.";

/** A move spends its pending uploads once, only when creating the destination thread. */
export class HandoffImport extends Context.Service<
  HandoffImport,
  {
    /**
     * The project a move lands in here, and for a No project thread with its own folder, the
     * folder recreated under the No project by its name, or by its name and the move when taken.
     */
    readonly destination: (
      input: OrchestratorMcpThreadImportInput,
      uploadOwner: string,
      fenced: boolean,
    ) => Effect.Effect<
      {
        readonly projectId: ProjectId;
        readonly workspace?: (
          threadId: ThreadId,
        ) => Effect.Effect<ThreadImportService.ImportedWorkspace, OrchestratorMcpFailure>;
      },
      OrchestratorMcpFailure,
      ManagedProjectFolders.ManagedProjectFolders
    >;
    readonly applyBundle: (input: {
      readonly projectId: ProjectId;
      readonly repoRoot: string;
      readonly handoffId: string;
      readonly uploadOwner: string;
      readonly fenced: boolean;
      readonly bundle: NonNullable<OrchestratorMcpThreadImportInput["bundle"]>;
      readonly subagentBranches?: OrchestratorMcpThreadImportInput["subagentBranches"];
    }) => Effect.Effect<ThreadImportService.ImportedWorkspace, OrchestratorMcpFailure>;
    /** Puts files that came for a subagent's task in a temporary folder of their own, its path. */
    readonly placeFiles: (input: {
      readonly handoffId: string;
      readonly uploadOwner: string;
      readonly files: { readonly attachmentId: string; readonly commit: string };
    }) => Effect.Effect<string, OrchestratorMcpFailure>;
  }
>()("t3/peer/handoff/HandoffImport") {}

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

const isPlainSegment = (segment: string) =>
  segment !== "" &&
  segment !== "." &&
  segment !== ".." &&
  !segment.includes("/") &&
  !segment.includes("\\") &&
  !CONTROL_CHARS.test(segment) &&
  segment.replace(/[. ]+$/, "").toLowerCase() !== ".git";

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* HandoffGit.HandoffGit;
  const uploadOwners = yield* PendingUploadOwners.PendingUploadOwners;

  /** Where a file the caller uploaded here lies, if it is that caller's pending upload. */
  const pendingBundle = Effect.fn("HandoffImport.pendingBundle")(function* (
    attachmentId: string,
    uploadOwner: string,
  ) {
    if (parseThreadSegmentFromAttachmentId(attachmentId) !== "pending") {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The file must be a pending upload from t3_attachment_prepare_upload.",
      });
    }
    if (!uploadOwners.owns(attachmentId, uploadOwner)) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: UPLOAD_OWNER_REFUSAL,
      });
    }
    const bundlePath = resolveAttachmentPathById({
      attachmentsDir: config.attachmentsDir,
      attachmentId,
    });
    if (bundlePath === null) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The upload was not found. Upload it again.",
      });
    }
    return bundlePath;
  });

  const cleanupPendingUpload = (attachmentId: string) =>
    deletePendingAttachment(attachmentId).pipe(
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.ignore,
      Effect.andThen(uploadOwners.forget(attachmentId)),
    );

  const applyBundle: HandoffImport["Service"]["applyBundle"] = Effect.fn(
    "HandoffImport.applyBundle",
  )(function* (input) {
    const bundlePath = yield* pendingBundle(input.bundle.attachmentId, input.uploadOwner);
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
        commit: cleanupPendingUpload(input.bundle.attachmentId),
      } satisfies ThreadImportService.ImportedWorkspace;
    }).pipe(Effect.tapError(() => cleanupPendingUpload(input.bundle.attachmentId)));
  });

  const placeFiles: HandoffImport["Service"]["placeFiles"] = Effect.fn("HandoffImport.placeFiles")(
    function* ({ handoffId, uploadOwner, files }) {
      const bundlePath = yield* pendingBundle(files.attachmentId, uploadOwner);
      return yield* Effect.gen(function* () {
        const folder = path.join(
          yield* fileSystem.makeTempDirectory({ prefix: "t3-task-files-" }),
          "files",
        );
        yield* git.applyFolder({
          folder,
          handoffId,
          files: { bundlePath, commit: files.commit },
          checkouts: [],
        });
        return folder;
      }).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
        ),
        Effect.ensuring(cleanupPendingUpload(files.attachmentId)),
      );
    },
  );

  const applyScratch = Effect.fn("HandoffImport.applyScratch")(function* (input: {
    readonly scratchRoot: string;
    readonly handoffId: string;
    readonly uploadOwner: string;
    readonly fenced: boolean;
    readonly folder: OrchestrationV2ThreadHandoffScratchFolder;
  }) {
    const { folder } = input;
    const uploads = [
      ...(folder.files === undefined ? [] : [folder.files.attachmentId]),
      ...folder.checkouts.map((checkout) => checkout.bundle.attachmentId),
    ];
    const cleanupUploads = Effect.forEach(uploads, cleanupPendingUpload, { discard: true });
    return yield* Effect.gen(function* () {
      if (!isPlainSegment(folder.name) || !(folder.cwd?.split("/").every(isPlainSegment) ?? true)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The folder must be named by one path segment, and its cwd lie inside it.",
        });
      }
      const files =
        folder.files === undefined
          ? undefined
          : {
              bundlePath: yield* pendingBundle(folder.files.attachmentId, input.uploadOwner),
              commit: folder.files.commit,
            };
      const checkouts = yield* Effect.forEach(folder.checkouts, (checkout) =>
        pendingBundle(checkout.bundle.attachmentId, input.uploadOwner).pipe(
          Effect.map((bundlePath) => ({
            path: checkout.path,
            bundlePath,
            branch: checkout.bundle.branch,
            tip: checkout.bundle.tip,
            snapshot: checkout.bundle.snapshot,
            remoteUrl: checkout.remoteUrl,
          })),
        ),
      );
      const preferred = path.join(input.scratchRoot, folder.name);
      // An earlier move of this folder, or a folder of the same name, may sit there already.
      const target = (yield* fileSystem.exists(preferred).pipe(Effect.orElseSucceed(() => true)))
        ? `${preferred}-${input.handoffId.slice(0, 8)}`
        : preferred;
      const { undo } = yield* git
        .applyFolder({
          folder: target,
          handoffId: input.handoffId,
          fenced: input.fenced,
          ...(files === undefined ? {} : { files }),
          checkouts,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              // Folder setup fails before the imported thread is written.
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
          ),
        );
      return {
        worktreePath:
          folder.cwd === undefined ? target : path.join(target, ...folder.cwd.split("/")),
        branch: null,
        undo,
        commit: cleanupUploads,
      } satisfies ThreadImportService.ImportedWorkspace;
    }).pipe(Effect.tapError(() => cleanupUploads));
  });

  const destination: HandoffImport["Service"]["destination"] = Effect.fn(
    "HandoffImport.destination",
  )(function* (input, uploadOwner, fenced) {
    const { scratch } = input;
    if (scratch === undefined) {
      if (input.projectId === undefined)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A move needs a project or a No project folder.",
        });
      return { projectId: input.projectId };
    }
    if (
      input.projectId !== undefined ||
      input.bundle !== undefined ||
      input.worktreePath !== undefined ||
      input.branch !== undefined ||
      input.subagentBranches !== undefined
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "A No project thread brings its own folder; omit projectId, worktreePath, branch, bundle and subagentBranches.",
      });
    }
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const unavailable = (error: ManagedProjectFolders.ScratchError) =>
      new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    const { projectId } = yield* folders.ensureScratchProject.pipe(Effect.mapError(unavailable));
    const { folder } = scratch;
    if (folder === undefined) return { projectId };
    const scratchRoot = yield* folders.scratchRoot;
    if (Option.isNone(scratchRoot)) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The No project folder is unavailable here.",
      });
    }
    return {
      projectId,
      workspace: () =>
        applyScratch({
          scratchRoot: scratchRoot.value,
          handoffId: input.source.handoffId,
          uploadOwner,
          fenced,
          folder,
        }),
    };
  });

  return HandoffImport.of({ applyBundle, placeFiles, destination });
});

export const layer = Layer.effect(HandoffImport, make).pipe(
  Layer.provide(PendingUploadOwners.layer),
);
