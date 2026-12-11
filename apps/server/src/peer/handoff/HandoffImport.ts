<<<<<<< HEAD
import { OrchestratorMcpFailure, type ProjectId } from "@t3tools/contracts";
||||||| 163c174803
import { OrchestratorMcpFailure } from "@t3tools/contracts";
=======
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
  type ProjectId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
>>>>>>> 48308f146c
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
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { resolveWorktreesDirectory } from "../../worktreesDirectory.ts";
import * as HandoffGit from "./HandoffGit.ts";

/**
 * The checkout a handed-off thread works in here: its uploaded bundle, applied in a new worktree
 * or back in the checkout a returning thread left. The upload is spent unless the return falls
 * back to a new worktree; the worktree and branch are undone if the import fails.
 */
export class HandoffImport extends Context.Service<
  HandoffImport,
  {
    readonly applyBundle: (input: {
      readonly projectId: ProjectId;
      readonly repoRoot: string;
      readonly handoffId: string;
<<<<<<< HEAD
      readonly bundle: {
        readonly attachmentId: string;
        readonly branch: string | null;
        readonly tip: string;
        readonly snapshot: string;
      };
    }) => Effect.Effect<
      ThreadImportService.ImportedWorkspace,
      OrchestratorMcpFailure | ThreadImportService.ReturningCheckoutChangedError
    >;
    /** What a thread that moved away from here left: its checkout and what `pack` kept of it. */
    readonly departure: (input: {
      readonly worktreePath: string | null;
      readonly projectId: ProjectId;
      readonly handoffId: string;
    }) => Effect.Effect<
      | {
          readonly _tag: "Left";
          readonly checkout: string;
          readonly tip: string;
          readonly snapshot: string;
        }
      | { readonly _tag: "Missing"; readonly checkout: string | null; readonly reason: string }
    >;
||||||| 163c174803
      readonly bundle: {
        readonly attachmentId: string;
        readonly branch: string | null;
        readonly tip: string;
        readonly snapshot: string;
      };
    }) => Effect.Effect<ThreadImportService.ImportedWorkspace, OrchestratorMcpFailure>;
=======
      readonly uploadOwner: string;
      readonly fenced: boolean;
      readonly bundle: NonNullable<OrchestratorMcpThreadImportInput["bundle"]>;
      readonly subagentBranches?: OrchestratorMcpThreadImportInput["subagentBranches"];
    }) => Effect.Effect<ThreadImportService.ImportedWorkspace, OrchestratorMcpFailure>;
>>>>>>> 48308f146c
  }
>()("t3/peer/handoff/HandoffImport") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectService.ProjectService;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* HandoffGit.HandoffGit;
  const uploadOwners = yield* PendingUploadOwners.PendingUploadOwners;

  const toFailure = (error: { readonly message: string }) =>
    new OrchestratorMcpFailure({
      // Git setup failures occur before the imported thread is written.
      code: "invalid_request",
      message: error.message,
    });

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
<<<<<<< HEAD
    const returning = yield* ThreadImportService.ReturningCheckout;
    // A changed checkout sends the return on to a new worktree, which applies this same upload.
    let keepUpload = false;
    return yield* Effect.gen(function* () {
      if (returning?._tag === "InPlace") {
        const applied = yield* git
          .applyInPlace({
            worktreePath: returning.worktreePath,
            departureHandoffId: returning.departureHandoffId,
            handoffId: input.handoffId,
            bundlePath,
            tip: input.bundle.tip,
            snapshot: input.bundle.snapshot,
          })
          .pipe(
            Effect.mapError((error) => {
              const reason =
                error._tag === "HandoffCheckoutChangedError"
                  ? error.reason
                  : error._tag === "HandoffBranchDivergedError"
                    ? "the work coming back was rewritten and no longer builds on the commit it left from"
                    : undefined;
              if (reason === undefined) return toFailure(error);
              keepUpload = true;
              return new ThreadImportService.ReturningCheckoutChangedError({ reason });
||||||| 163c174803
    const worktreesSetting = yield* settings.getSettings.pipe(
      Effect.map((current) => current.worktreesDirectory),
      Effect.orElseSucceed(() => ""),
    );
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
    const name = (input.bundle.branch ?? `handoff-${input.handoffId}`).replace(/\//g, "-");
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
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              // Git setup failures occur before the imported thread is written.
              code: "invalid_request",
              message: error.message,
=======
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
            new OrchestratorMcpFailure({
              // Known pre-import failure: let the source thread fail cleanly instead of retrying forever.
              code: "invalid_request",
              message: "Could not read server settings for this project. Try moving again.",
>>>>>>> 48308f146c
            }),
<<<<<<< HEAD
          );
        return {
          worktreePath: returning.worktreePath,
          branch: applied.branch,
          undo: applied.undo,
        } satisfies ThreadImportService.ImportedWorkspace;
      }
      const branch = returning?._tag === "FreshBranch" ? returning.branch : input.bundle.branch;
      const worktreesSetting = yield* settings.getSettings.pipe(
        Effect.map((current) => current.worktreesDirectory),
        Effect.orElseSucceed(() => ""),
||||||| 163c174803
        ),
        Effect.ensuring(
          deletePendingAttachment(input.bundle.attachmentId).pipe(
            Effect.provideService(ServerConfig.ServerConfig, config),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.ignore,
          ),
        ),
=======
        ),
>>>>>>> 48308f146c
      );
<<<<<<< HEAD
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
      const name = (branch ?? `handoff-${input.handoffId}`).replace(/\//g, "-");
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
          branch,
          tip: input.bundle.tip,
          snapshot: input.bundle.snapshot,
        })
        .pipe(Effect.mapError(toFailure));
      return {
        worktreePath,
        branch: applied.branch,
        undo: applied.undo,
      } satisfies ThreadImportService.ImportedWorkspace;
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() =>
          keepUpload
            ? Effect.void
            : deletePendingAttachment(input.bundle.attachmentId).pipe(
                Effect.provideService(ServerConfig.ServerConfig, config),
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.ignore,
              ),
        ),
      ),
    );
||||||| 163c174803
    return {
      worktreePath,
      branch: applied.branch,
      undo: applied.undo,
    } satisfies ThreadImportService.ImportedWorkspace;
=======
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
    }).pipe(Effect.ensuring(cleanupPendingUpload));
>>>>>>> 48308f146c
  });

  const departure: HandoffImport["Service"]["departure"] = Effect.fn("HandoffImport.departure")(
    function* (input) {
      const project = yield* projects.getById(input.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const checkout = input.worktreePath ?? project?.workspaceRoot ?? null;
      if (checkout === null) {
        return { _tag: "Missing", checkout, reason: "its project has no checkout here" } as const;
      }
      if (!(yield* fileSystem.exists(checkout).pipe(Effect.orElseSucceed(() => false)))) {
        return { _tag: "Missing", checkout, reason: "the checkout is gone" } as const;
      }
      const left = yield* git
        .departedAt({ cwd: checkout, handoffId: input.handoffId })
        .pipe(Effect.orElseSucceed(() => null));
      if (left === null) {
        return {
          _tag: "Missing",
          checkout,
          reason: "the snapshot taken when the thread left is gone",
        } as const;
      }
      return { _tag: "Left", checkout, ...left } as const;
    },
  );

  return HandoffImport.of({ applyBundle, departure });
});

export const layer = Layer.effect(HandoffImport, make).pipe(
  Layer.provide(PendingUploadOwners.layer),
);
