// @effect-diagnostics nodeBuiltinImport:off -- readdir fast pre-skip for auto-rename siblings avoids O(N) realpath syscalls.
import * as NodeFSP from "node:fs/promises";

import {
  type ProjectCreateUploadUrlInput,
  type ProjectCreateUploadUrlResult,
  ProjectUploadConflictMode,
  WORKSPACE_FILE_UPLOAD_ROUTE_PREFIX,
  WORKSPACE_FILE_UPLOAD_URL_TTL_MS,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type * as AssetSigner from "../assets/AssetSigner.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "../auth/utils.ts";
import type * as KnownWorkspaces from "./KnownWorkspaces.ts";
import type * as WorkspaceEntries from "./WorkspaceEntries.ts";
import {
  makeWorkspaceUploadStore,
  type StoreWorkspaceUploadResult,
} from "./WorkspaceFileUploadStore.ts";
import type * as WorkspacePaths from "./WorkspacePaths.ts";
import {
  type makeResolveWriteTarget,
  type ResolvedWorkspaceWriteTarget,
  type WorkspaceFilePathEscapeError,
  WorkspaceFileSystemOperationError,
  type WorkspacePathNotFileError,
  type WorkspaceUploadDirectoryCollisionError,
} from "./WorkspaceWriteTarget.ts";

export type { StoreWorkspaceUploadResult };

const MAX_AUTO_RENAME_ATTEMPTS = 10_000;
const MAX_TRACKED_UPLOAD_TOKENS = 4_096;

export class WorkspaceUploadSigningError extends Schema.TaggedError<WorkspaceUploadSigningError>()(
  "WorkspaceUploadSigningError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to load the workspace upload signing key.";
  }
}

export const WorkspaceUploadClaims = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("workspace-file-upload"),
  uploadId: Schema.String,
  cwd: Schema.String,
  relativePath: Schema.String,
  sizeBytes: Schema.Number,
  conflictMode: ProjectUploadConflictMode,
  expiresAt: Schema.Number,
});
export type WorkspaceUploadClaims = typeof WorkspaceUploadClaims.Type;

const workspaceUploadClaimsJson = Schema.fromJsonString(WorkspaceUploadClaims);
const decodeWorkspaceUploadClaims = Schema.decodeUnknownOption(workspaceUploadClaimsJson);
const encodeWorkspaceUploadClaims = Schema.encodeSync(workspaceUploadClaimsJson);

function decodeClaims(encodedPayload: string): WorkspaceUploadClaims | null {
  try {
    return Option.getOrNull(decodeWorkspaceUploadClaims(base64UrlDecodeUtf8(encodedPayload)));
  } catch {
    return null;
  }
}

function autoRenameRelativePath(relativePath: string, index: number): string {
  const slashIndex = relativePath.lastIndexOf("/");
  const directoryPrefix = slashIndex === -1 ? "" : relativePath.slice(0, slashIndex + 1);
  const baseName = slashIndex === -1 ? relativePath : relativePath.slice(slashIndex + 1);
  const dotIndex = baseName.lastIndexOf(".");
  const renamedBase =
    dotIndex > 0
      ? `${baseName.slice(0, dotIndex)} (${index})${baseName.slice(dotIndex)}`
      : `${baseName} (${index})`;
  return `${directoryPrefix}${renamedBase}`;
}

function capMapSize<K, V>(map: Map<K, V>, maxEntries: number): void {
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export const makeWorkspaceFileUploads = (deps: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly knownWorkspaces: KnownWorkspaces.KnownWorkspaces["Service"];
  readonly workspaceEntries: WorkspaceEntries.WorkspaceEntries["Service"];
  readonly signer: AssetSigner.AssetSigner["Service"];
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly writeTargets: ReturnType<typeof makeResolveWriteTarget>;
}) => {
  const {
    path,
    knownWorkspaces,
    signer,
    random,
    writeTargets: { resolveWriteTarget, inspectWriteTargetCollision },
  } = deps;

  const targetReservations = new Map<
    string,
    { readonly uploadId: string; readonly expiresAt: number; inFlight: boolean }
  >();
  const consumedUploads = new Map<string, number>();

  const sweepExpiredState = (nowMs: number) => {
    for (const [targetPath, entry] of targetReservations) {
      if (!entry.inFlight && entry.expiresAt <= nowMs) targetReservations.delete(targetPath);
    }
    for (const [uploadId, expiresAt] of consumedUploads) {
      if (expiresAt <= nowMs) consumedUploads.delete(uploadId);
    }
  };

  const findAvailableRenamedTarget = Effect.fn("WorkspaceFileUpload.findAvailableRenamedTarget")(
    function* (cwd: string, initialTarget: ResolvedWorkspaceWriteTarget) {
      const siblingEntries = yield* Effect.promise(() =>
        NodeFSP.readdir(path.dirname(initialTarget.realTargetPath)).catch(
          (): ReadonlyArray<string> => [],
        ),
      );
      const siblingNames = new Set(siblingEntries);
      for (let index = 1; index <= MAX_AUTO_RENAME_ATTEMPTS; index++) {
        const candidateRelativePath = autoRenameRelativePath(initialTarget.relativePath, index);
        const candidateBaseName = candidateRelativePath.split("/").at(-1) ?? candidateRelativePath;
        if (siblingNames.has(candidateBaseName)) continue;
        const candidateTarget = yield* resolveWriteTarget({
          cwd,
          relativePath: candidateRelativePath,
        });
        if (targetReservations.has(candidateTarget.realTargetPath)) continue;
        const candidateCheck = yield* inspectWriteTargetCollision({
          cwd,
          target: candidateTarget,
        }).pipe(
          Effect.catchTags({
            WorkspaceUploadDirectoryCollisionError: (error) =>
              error.collisionKind === "target-is-directory"
                ? Effect.succeed({ kind: "occupied" as const })
                : Effect.fail(error),
            WorkspacePathNotFileError: () => Effect.succeed({ kind: "occupied" as const }),
          }),
        );
        if (candidateCheck.kind === "missing") return candidateTarget;
      }
      return yield* new WorkspaceFileSystemOperationError({
        workspaceRoot: cwd,
        relativePath: initialTarget.relativePath,
        resolvedPath: initialTarget.realTargetPath,
        operationPath: initialTarget.realTargetPath,
        operation: "write-file",
        cause: new Error("Exceeded maximum auto-rename attempts."),
      });
    },
  );

  const createUploadUrl = Effect.fn("WorkspaceFileSystem.createUploadUrl")(function* (
    input: ProjectCreateUploadUrlInput,
  ): Effect.fn.Return<
    ProjectCreateUploadUrlResult,
    | WorkspaceFileSystemOperationError
    | WorkspaceFilePathEscapeError
    | WorkspacePathNotFileError
    | WorkspaceUploadDirectoryCollisionError
    | WorkspaceUploadSigningError
    | WorkspacePaths.WorkspacePathOutsideRootError
    | KnownWorkspaces.UnknownWorkspaceError
  > {
    yield* knownWorkspaces.assertContains(input.cwd);
    const nowMs = yield* Clock.currentTimeMillis;
    sweepExpiredState(nowMs);

    const conflictMode = input.conflictMode ?? "fail";
    const initialTarget = yield* resolveWriteTarget({
      cwd: input.cwd,
      relativePath: input.relativePath,
    });
    const initialCollision = yield* inspectWriteTargetCollision({
      cwd: input.cwd,
      target: initialTarget,
    });
    const existingReservation = targetReservations.get(initialTarget.realTargetPath);
    const existsForFail =
      initialCollision.kind === "existing-file" || existingReservation?.inFlight === true;
    const existsForRename =
      initialCollision.kind === "existing-file" || existingReservation !== undefined;

    if (conflictMode === "fail" && existsForFail) {
      return { status: "conflict", relativePath: initialTarget.relativePath };
    }

    const finalTarget =
      conflictMode === "rename" && existsForRename
        ? yield* findAvailableRenamedTarget(input.cwd, initialTarget)
        : initialTarget;
    const replacedExisting =
      !(conflictMode === "rename" && existsForRename) && initialCollision.kind === "existing-file";

    const uploadId = yield* random.uuidV4();
    const expiresAt = nowMs + WORKSPACE_FILE_UPLOAD_URL_TTL_MS;
    const encodedPayload = base64UrlEncode(
      encodeWorkspaceUploadClaims({
        version: 1,
        kind: "workspace-file-upload",
        uploadId,
        cwd: input.cwd,
        relativePath: finalTarget.relativePath,
        sizeBytes: input.sizeBytes,
        conflictMode,
        expiresAt,
      }),
    );
    const signature = yield* signer
      .sign(encodedPayload)
      .pipe(Effect.mapError((cause) => new WorkspaceUploadSigningError({ cause })));

    targetReservations.set(finalTarget.realTargetPath, {
      uploadId,
      expiresAt,
      inFlight: false,
    });
    capMapSize(targetReservations, MAX_TRACKED_UPLOAD_TOKENS);
    return {
      status: "ready",
      relativePath: finalTarget.relativePath,
      relativeUrl: `${WORKSPACE_FILE_UPLOAD_ROUTE_PREFIX}/${encodedPayload}.${signature}`,
      expiresAt,
      replacedExisting,
    };
  });

  const validateUploadToken = Effect.fn("WorkspaceFileSystem.validateUploadToken")(function* (
    token: string,
  ) {
    const [encodedPayload, signature, unexpectedSegment] = token.split(".");
    if (!encodedPayload || !signature || unexpectedSegment) return null;
    const verified = yield* signer.verify(encodedPayload, signature).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Failed to verify workspace upload token.", { cause }),
      ),
      Effect.orElseSucceed(() => false),
    );
    if (!verified) return null;
    const claims = decodeClaims(encodedPayload);
    const nowMs = yield* Clock.currentTimeMillis;
    sweepExpiredState(nowMs);
    if (!claims || claims.expiresAt <= nowMs || consumedUploads.has(claims.uploadId)) return null;
    return claims;
  });

  const storeUpload = makeWorkspaceUploadStore({
    ...deps,
    beginUploadExecution: (realTargetPath, claims) =>
      Effect.sync(() => {
        if (consumedUploads.has(claims.uploadId)) return false;
        consumedUploads.set(claims.uploadId, claims.expiresAt);
        capMapSize(consumedUploads, MAX_TRACKED_UPLOAD_TOKENS * 2);
        targetReservations.set(realTargetPath, {
          uploadId: claims.uploadId,
          expiresAt: claims.expiresAt,
          inFlight: true,
        });
        return true;
      }),
    finishUploadExecution: (realTargetPath, claims) =>
      Effect.sync(() => {
        if (targetReservations.get(realTargetPath)?.uploadId === claims.uploadId) {
          targetReservations.delete(realTargetPath);
        }
      }),
  });

  return { createUploadUrl, validateUploadToken, storeUpload };
};
