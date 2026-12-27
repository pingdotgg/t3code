import { type EnvironmentId, PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { isDirectUploadConnection, type PreparedConnection } from "../connection/index.ts";
import { directFileAttachmentUploadBytes } from "./attachments.ts";

export function isGitUploadPathSegment(segment: string): boolean {
  const normalized = (segment.split(":")[0] ?? "").replace(/[. ]+$/, "").toUpperCase();
  return normalized === ".GIT" || normalized === "GIT~1";
}

function isGitUploadRelativePath(relativePath: string): boolean {
  return relativePath
    .split(/[\\/]+/)
    .some((segment) => segment.length > 0 && isGitUploadPathSegment(segment));
}

function normalizeUploadTargetDirectory(targetDirectory: string): string {
  return targetDirectory
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== "." && segment !== "..")
    .join("/");
}

function normalizeUploadRelativePath(targetDirectory: string, relativePath: string): string | null {
  const segments = relativePath
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.length === 0 || segments.some((segment) => segment === "..")) {
    return null;
  }
  const normalizedTarget = normalizeUploadTargetDirectory(targetDirectory);
  return normalizedTarget.length > 0
    ? `${normalizedTarget}/${segments.join("/")}`
    : segments.join("/");
}

export function workspaceUploadMaxBytes(
  connection: Pick<PreparedConnection, "target" | "httpBaseUrl"> | null,
  tailscalePeer?: boolean,
): number {
  return directFileAttachmentUploadBytes(
    PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
    isDirectUploadConnection(connection, tailscalePeer),
  );
}

export function formatWorkspaceUploadBytes(
  sizeBytes: number,
  resolve: MFunctionType = mFallback,
): string {
  if (sizeBytes <= 0) return resolve(msg("0 B"));
  const gib = 1024 * 1024 * 1024;
  const mib = 1024 * 1024;
  const kib = Math.max(1, Math.ceil(sizeBytes / 1024));
  if (sizeBytes >= gib || Number((sizeBytes / mib).toFixed(1)) >= 1024) {
    const value = sizeBytes % gib === 0 ? String(sizeBytes / gib) : (sizeBytes / gib).toFixed(1);
    return resolve(msg("{size} GB", { size: value }));
  }
  if (kib >= 1024) {
    const value = sizeBytes % mib === 0 ? String(sizeBytes / mib) : (sizeBytes / mib).toFixed(1);
    return resolve(msg("{size} MB", { size: value }));
  }
  return resolve(msg("{size} KB", { size: kib }));
}

function workspaceUploadTooLargeMessage(
  name: string,
  maxBytes: number,
  resolve: MFunctionType = mFallback,
): string {
  return resolve(
    msg("''{name}'' exceeds the {size} upload limit for this connection.", {
      name,
      size: formatWorkspaceUploadBytes(maxBytes, resolve),
    }),
  );
}

export function skippedGitEntriesNotice(
  skippedGitCount: number,
  resolve: MFunctionType = mFallback,
): string {
  return resolve(
    msg(
      "{count, plural, one {Skipped {count} .git entry during upload.} other {Skipped {count} .git entries during upload.}}",
      { count: skippedGitCount },
    ),
  );
}

export interface WorkspaceUploadCandidate<Source> {
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly mimeType?: string;
  readonly source: Source;
}

export interface PreparedWorkspaceUploads<Source> {
  readonly accepted: ReadonlyArray<{
    readonly relativePath: string;
    readonly targetDirectory: string;
    readonly sizeBytes: number;
    readonly mimeType: string;
    readonly source: Source;
  }>;
  readonly skippedGitCount: number;
  readonly rejectedErrors: ReadonlyArray<{
    readonly relativePath: string;
    readonly reason: string;
  }>;
}

export function prepareWorkspaceUploadCandidates<Source>(input: {
  readonly candidates: ReadonlyArray<WorkspaceUploadCandidate<Source>>;
  readonly targetDirectory: string;
  readonly maxUploadBytes: number;
  readonly extraSkippedGitCount?: number;
  readonly resolve?: MFunctionType;
}): PreparedWorkspaceUploads<Source> {
  const resolve = input.resolve ?? mFallback;
  const normalizedTarget = normalizeUploadTargetDirectory(input.targetDirectory);
  if (normalizedTarget.length > 0 && isGitUploadRelativePath(normalizedTarget)) {
    return {
      accepted: [],
      skippedGitCount: (input.extraSkippedGitCount ?? 0) + input.candidates.length,
      rejectedErrors: [],
    };
  }
  let skippedGitCount = input.extraSkippedGitCount ?? 0;
  const accepted: Array<PreparedWorkspaceUploads<Source>["accepted"][number]> = [];
  const rejectedErrors: Array<{ readonly relativePath: string; readonly reason: string }> = [];

  for (const candidate of input.candidates) {
    if (isGitUploadRelativePath(candidate.relativePath)) {
      skippedGitCount += 1;
      continue;
    }
    const normalizedPath = normalizeUploadRelativePath(normalizedTarget, candidate.relativePath);
    if (normalizedPath === null) {
      rejectedErrors.push({
        relativePath: candidate.relativePath,
        reason: resolve(
          msg("Invalid upload file path ''{path}''.", { path: candidate.relativePath }),
        ),
      });
      continue;
    }
    if (candidate.sizeBytes > input.maxUploadBytes) {
      const displayName = normalizedPath.split("/").at(-1) ?? normalizedPath;
      rejectedErrors.push({
        relativePath: normalizedPath,
        reason: workspaceUploadTooLargeMessage(displayName, input.maxUploadBytes, resolve),
      });
      continue;
    }
    accepted.push({
      relativePath: normalizedPath,
      targetDirectory: normalizedTarget,
      sizeBytes: Math.max(0, candidate.sizeBytes),
      mimeType: candidate.mimeType?.trim() || "application/octet-stream",
      source: candidate.source,
    });
  }
  return { accepted, skippedGitCount, rejectedErrors };
}

export type WorkspaceUploadConflictChoice = "overwrite" | "skip" | "rename" | "cancel";

export interface WorkspaceUploadConflictResolution {
  readonly choice: WorkspaceUploadConflictChoice;
  readonly applyToAll: boolean;
}

export interface WorkspaceUploadConflictPrompt {
  readonly itemId: string;
  readonly relativePath: string;
  readonly canApplyToAll: boolean;
}

export type WorkspaceUploadItemStatus =
  | "queued"
  | "uploading"
  | "conflict"
  | "completed"
  | "skipped"
  | "failed"
  | "cancelled";

export interface WorkspaceUploadItemState<Source> {
  readonly id: string;
  readonly relativePath: string;
  readonly finalRelativePath: string;
  readonly targetDirectory: string;
  readonly sizeBytes: number;
  readonly uploadedBytes: number;
  readonly mimeType: string;
  readonly source: Source;
  readonly status: WorkspaceUploadItemStatus;
  readonly error: string | null;
  readonly replacedExisting: boolean;
}

export type WorkspaceUploadBatchStatus =
  | "uploading"
  | "conflict"
  | "completed"
  | "failed"
  | "cancelled";

export interface WorkspaceUploadBatchSnapshot<Source> {
  readonly status: WorkspaceUploadBatchStatus;
  readonly totalFiles: number;
  readonly completedFiles: number;
  readonly skippedFiles: number;
  readonly failedFiles: number;
  readonly skippedGitCount: number;
  readonly totalBytes: number;
  readonly uploadedBytes: number;
  readonly progressFraction: number;
  readonly items: ReadonlyArray<WorkspaceUploadItemState<Source>>;
  readonly firstError: string | null;
  readonly pendingConflict: WorkspaceUploadConflictPrompt | null;
}

export interface WorkspaceUploadSettledSummary {
  readonly completedPaths: ReadonlyArray<string>;
  readonly overwrittenPaths: ReadonlyArray<string>;
  readonly targetDirectories: ReadonlyArray<string>;
  readonly skippedGitCount: number;
}

export interface PermitPool {
  acquire(environmentId: EnvironmentId, signal: AbortSignal): Promise<() => void>;
}

export function createEnvironmentPermitPool(concurrencyPerEnvironment: number): PermitPool {
  const states = new Map<
    EnvironmentId,
    { active: number; readonly queue: Array<{ grant: () => void; cancel: () => void }> }
  >();

  return {
    acquire(environmentId, signal) {
      if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
      let state = states.get(environmentId);
      if (!state) {
        state = { active: 0, queue: [] };
        states.set(environmentId, state);
      }
      const makeReleaser = () => {
        let released = false;
        return () => {
          if (released) return;
          released = true;
          const current = states.get(environmentId);
          if (!current) return;
          const next = current.queue.shift();
          if (next) next.grant();
          else {
            current.active = Math.max(0, current.active - 1);
            if (current.active === 0) states.delete(environmentId);
          }
        };
      };
      if (state.active < concurrencyPerEnvironment) {
        state.active += 1;
        return Promise.resolve(makeReleaser());
      }
      return new Promise<() => void>((resolve, reject) => {
        const entry = {
          grant: () => {
            signal.removeEventListener("abort", onAbort);
            resolve(makeReleaser());
          },
          cancel: () => reject(new DOMException("Aborted", "AbortError")),
        };
        const onAbort = () => {
          const index = state!.queue.indexOf(entry);
          if (index !== -1) state!.queue.splice(index, 1);
          entry.cancel();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        state!.queue.push(entry);
      });
    },
  };
}

export function computeUploadBatchSnapshot<Source>(input: {
  readonly items: ReadonlyArray<WorkspaceUploadItemState<Source>>;
  readonly skippedGitCount: number;
  readonly batchRunning: boolean;
  readonly pendingConflict: WorkspaceUploadConflictPrompt | null;
}): WorkspaceUploadBatchSnapshot<Source> | null {
  const { items, skippedGitCount, batchRunning, pendingConflict } = input;
  if (items.length === 0 && skippedGitCount === 0) return null;
  let completedFiles = 0;
  let skippedFiles = 0;
  let failedFiles = 0;
  let activeFiles = 0;
  let cancelledFiles = 0;
  let totalBytes = 0;
  let uploadedBytes = 0;
  let firstError: string | null = null;

  for (const item of items) {
    if (item.status !== "skipped" && item.status !== "cancelled") totalBytes += item.sizeBytes;
    if (item.status === "completed") {
      completedFiles += 1;
      uploadedBytes += item.sizeBytes;
    } else if (item.status === "skipped") skippedFiles += 1;
    else if (item.status === "failed") {
      failedFiles += 1;
      if (firstError === null && item.error !== null) firstError = item.error;
    } else if (item.status === "cancelled") cancelledFiles += 1;
    else {
      activeFiles += 1;
      uploadedBytes += Math.min(item.sizeBytes, Math.max(0, item.uploadedBytes));
    }
  }

  const status: WorkspaceUploadBatchStatus =
    pendingConflict !== null
      ? "conflict"
      : activeFiles > 0 || batchRunning
        ? "uploading"
        : cancelledFiles > 0 && failedFiles === 0
          ? "cancelled"
          : failedFiles > 0
            ? "failed"
            : "completed";
  const progressFraction =
    totalBytes > 0
      ? Math.min(1, uploadedBytes / totalBytes)
      : items.length > 0
        ? Math.min(1, (completedFiles + skippedFiles) / items.length)
        : 1;

  return {
    status,
    totalFiles: items.length,
    completedFiles,
    skippedFiles,
    failedFiles,
    skippedGitCount,
    totalBytes,
    uploadedBytes,
    progressFraction,
    items: [...items],
    firstError,
    pendingConflict,
  };
}
