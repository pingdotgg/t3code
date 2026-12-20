import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
  type OrchestratorMcpThreadImportManifest,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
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
import * as HandoffScratch from "./HandoffScratch.ts";
import * as TaskFolderStore from "../../workspace/TaskFolderStore.ts";

export const UPLOAD_OWNER_REFUSAL = "Only the caller that prepared a pending upload can import it.";

/** A move spends its pending upload once, only when creating the destination thread. */
export class HandoffImport extends Context.Service<
  HandoffImport,
  {
    readonly destination: (
      input: OrchestratorMcpThreadImportInput,
      uploadOwner: string,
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
    readonly applyManifest: (input: {
      readonly projectId: ProjectId;
      readonly repoRoot: string;
      readonly handoffId: string;
      readonly uploadOwner: string;
      readonly fenced: boolean;
      readonly manifest: OrchestratorMcpThreadImportManifest;
      readonly destinationTrackedFolders?: ReadonlyArray<{
        readonly path: string;
        readonly name: string;
      }>;
    }) => Effect.Effect<ThreadImportService.ImportedWorkspace, OrchestratorMcpFailure>;
  }
>()("t3/peer/handoff/HandoffImport") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* HandoffGit.HandoffGit;
  const taskFolderStore = yield* Effect.serviceOption(TaskFolderStore.TaskFolderStore);
  const uploadOwners = yield* PendingUploadOwners.PendingUploadOwners;

  const pendingUpload = Effect.fn("HandoffImport.pendingUpload")(function* (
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
    const cleanupPendingUpload = deletePendingAttachment(attachmentId).pipe(
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.ignore,
      Effect.andThen(uploadOwners.forget(attachmentId)),
    );
    return { bundlePath, cleanupPendingUpload };
  });

  const normalizedManifestPath = (raw: string): string | null => {
    const relative = raw.replaceAll("\\", "/");
    if (relative === "" || relative.startsWith("/") || /[\x00-\x1f\x7f]/.test(relative)) {
      return null;
    }
    const segments = relative.split("/");
    if (
      segments.some(
        (segment) =>
          segment === "" ||
          segment === "." ||
          segment === ".." ||
          segment.includes(":") ||
          segment.replace(/[. ]+$/, "").toLowerCase() === ".git",
      )
    ) {
      return null;
    }
    return segments.join("/");
  };

  const realLocation = (target: string): Effect.Effect<string> =>
    fileSystem.realPath(target).pipe(
      Effect.catch(() => {
        const parent = path.dirname(target);
        return parent === target
          ? Effect.succeed(target)
          : Effect.map(realLocation(parent), (real) => path.join(real, path.basename(target)));
      }),
    );

  const isContained = (root: string, target: string) => {
    const relative = path.relative(root, target);
    return (
      relative !== "" &&
      !path.isAbsolute(relative) &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`)
    );
  };

  const isWithin = (root: string, target: string) => {
    const relative = path.relative(root, target);
    return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
  };

  const destination: HandoffImport["Service"]["destination"] = Effect.fn(
    "HandoffImport.destination",
  )(function* (input, uploadOwner) {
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
        message: "A No project move picks its own folder and cannot include a Git checkout.",
      });
    }
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const unavailable = (error: ManagedProjectFolders.ScratchError) =>
      new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    const { projectId } = yield* folders.ensureScratchProject.pipe(Effect.mapError(unavailable));
    const workspace = Effect.fn("HandoffImport.applyScratch")(function* (threadId: ThreadId) {
      const { bundlePath, cleanupPendingUpload } = yield* pendingUpload(scratch, uploadOwner);
      return yield* Effect.gen(function* () {
        const folder = yield* folders
          .folderForThread({ projectId, threadId, text: input.title })
          .pipe(Effect.mapError(unavailable));
        if (Option.isNone(folder))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Could not create a No project folder.",
          });
        const undo = fileSystem.remove(folder.value, { recursive: true }).pipe(Effect.ignore);
        yield* HandoffScratch.unpack(bundlePath, folder.value).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.onError(() => undo),
        );
        return {
          worktreePath: folder.value,
          branch: null,
          undo,
          commit: cleanupPendingUpload,
        } satisfies ThreadImportService.ImportedWorkspace;
      }).pipe(Effect.tapError(() => cleanupPendingUpload));
    });
    return { projectId, workspace };
  });

  const applyBundle: HandoffImport["Service"]["applyBundle"] = Effect.fn(
    "HandoffImport.applyBundle",
  )(function* (input) {
    const { bundlePath, cleanupPendingUpload } = yield* pendingUpload(
      input.bundle.attachmentId,
      input.uploadOwner,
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
        commit: cleanupPendingUpload,
      } satisfies ThreadImportService.ImportedWorkspace;
    }).pipe(Effect.tapError(() => cleanupPendingUpload));
  });

  const applyManifest: HandoffImport["Service"]["applyManifest"] = Effect.fn(
    "HandoffImport.applyManifest",
  )(function* (input) {
    if (input.manifest.repositories.length === 0) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "A multi-repository handoff needs at least one repository.",
      });
    }
    const currentSettings = yield* settings.getSettings.pipe(
      Effect.tapError((error) =>
        Effect.logWarning("handoff-import.settings-read-failed", { error }),
      ),
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Could not read server settings for this project. Try moving again.",
          }),
      ),
    );
    const parent = resolveWorktreesDirectory(
      currentSettings.worktreesDirectory,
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
    const first = input.manifest.repositories[0]!;
    const branchName = (first.bundle.branch ?? "")
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .trim();
    const safeHandoffId = input.handoffId.replace(/[^A-Za-z0-9_-]/g, "_") || "handoff";
    const name =
      branchName === "" || branchName === "."
        ? `handoff-${safeHandoffId.slice(0, 64)}`
        : branchName;
    const parentRoot = path.resolve(parent, path.basename(input.repoRoot));
    const taskRoot = path.resolve(parentRoot, `${name}-${safeHandoffId.slice(0, 64)}`);
    if (!isContained(parentRoot, taskRoot)) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The multi-repository handoff has an unsafe destination path.",
      });
    }
    const applied: Array<{
      readonly undo: Effect.Effect<void>;
      readonly attachment: string;
      readonly repositoryPath: string;
      readonly worktreePath: string;
      readonly name: string;
      readonly branch: string | null;
    }> = [];
    let ownsRoot = false;
    const undo = Effect.gen(function* () {
      yield* Effect.forEach(applied.toReversed(), (entry) => entry.undo, { discard: true });
      if (ownsRoot) {
        if (Option.isSome(taskFolderStore)) {
          yield* taskFolderStore.value.remove(taskRoot).pipe(Effect.ignore);
        }
        yield* fileSystem.remove(taskRoot, { recursive: true, force: true }).pipe(Effect.ignore);
      }
    });
    const cleanup = Effect.forEach(
      input.manifest.repositories,
      ({ bundle }) =>
        pendingUpload(bundle.attachmentId, input.uploadOwner).pipe(
          Effect.flatMap((p) => p.cleanupPendingUpload),
          Effect.ignore,
        ),
      { discard: true },
    );
    yield* Effect.gen(function* () {
      const normalizedPaths = new Set<string>();
      const names = new Set<string>();
      for (const entry of input.manifest.repositories) {
        const relative = normalizedManifestPath(entry.path);
        const pathKey = relative?.toLowerCase();
        const nameKey = entry.name.toLowerCase();
        if (
          relative === null ||
          normalizedPaths.has(pathKey!) ||
          names.has(nameKey) ||
          !isContained(taskRoot, path.resolve(taskRoot, relative)) ||
          [...normalizedPaths].some(
            (existing) =>
              existing === pathKey ||
              existing.startsWith(`${pathKey}/`) ||
              pathKey!.startsWith(`${existing}/`),
          )
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `The multi-repository manifest has an unsafe or duplicate path for ${entry.name}.`,
          });
        }
        normalizedPaths.add(pathKey!);
        names.add(nameKey);
      }
      yield* fileSystem.makeDirectory(parentRoot, { recursive: true }).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("handoff-import.worktree-create-failed", { error }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Could not create the multi-repository worktree.",
            }),
        ),
      );
      yield* fileSystem.makeDirectory(taskRoot).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("handoff-import.worktree-create-failed", { error }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "The multi-repository worktree already exists or could not be created.",
            }),
        ),
      );
      ownsRoot = true;
      const submodules = resolveProjectSettings(currentSettings, input.projectId).settings
        .worktreeSubmodules;
      for (const [index, entry] of input.manifest.repositories.entries()) {
        const relative = normalizedManifestPath(entry.path)!;
        const tracked = input.destinationTrackedFolders?.find(
          (folder) => folder.name === entry.name,
        );
        const repoRoot = tracked?.path ?? path.join(input.repoRoot, relative);
        if (!(yield* git.canPack(repoRoot))) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `The destination repository for ${entry.name} is missing or has no commit.`,
          });
        }
        const prepared = yield* pendingUpload(entry.bundle.attachmentId, input.uploadOwner);
        const worktreePath = path.join(taskRoot, relative);
        const realRoot = yield* realLocation(taskRoot);
        const realParent = yield* realLocation(path.dirname(worktreePath));
        if (!isWithin(realRoot, realParent)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `The destination repository for ${entry.name} escapes the handoff worktree.`,
          });
        }
        const appliedRepo = yield* git
          .apply({
            repoRoot,
            worktreePath,
            handoffId: `${input.handoffId}-${index}`,
            bundlePath: prepared.bundlePath,
            branch: entry.bundle.branch,
            tip: entry.bundle.tip,
            snapshot: entry.bundle.snapshot,
            submodules,
            fenced: input.fenced,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
            ),
          );
        applied.push({
          undo: appliedRepo.undo,
          attachment: entry.bundle.attachmentId,
          repositoryPath: repoRoot,
          worktreePath,
          name: entry.name,
          branch: appliedRepo.branch,
        });
      }
      if (Option.isNone(taskFolderStore)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Could not register the imported multi-repository worktree.",
        });
      }
      yield* taskFolderStore.value
        .put({
          root: taskRoot,
          projectId: input.projectId,
          projectRoot: input.repoRoot,
          anchor: input.repoRoot,
          projectPath: taskRoot,
          projectIsWorktree: false,
          repositories: applied.map(({ repositoryPath, worktreePath, name: repositoryName }) => ({
            repositoryPath,
            worktreePath,
            name: repositoryName,
          })),
        })
        .pipe(
          Effect.tapError((error) =>
            Effect.logWarning("handoff-import.task-folder-register-failed", { error }),
          ),
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Could not register the imported multi-repository worktree.",
              }),
          ),
        );
    }).pipe(Effect.onError(() => undo.pipe(Effect.andThen(cleanup.pipe(Effect.ignore)))));
    return {
      worktreePath: taskRoot,
      branch: applied[0]?.branch ?? null,
      undo,
      commit: cleanup,
    } satisfies ThreadImportService.ImportedWorkspace;
  });

  return HandoffImport.of({ applyBundle, applyManifest, destination });
});

export const layer = Layer.effect(HandoffImport, make).pipe(
  Layer.provide(PendingUploadOwners.layer),
);
