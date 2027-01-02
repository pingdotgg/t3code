const RECORDING_PROOF_MAX_TITLE_LENGTH = 160;
const RECORDING_PROOF_MAX_DETAIL_LENGTH = 280;
export const RECORDING_PROOF_MAX_CHECKPOINTS = 32;

export type RecordingProofCheckpointStatus = "passed" | "failed";
export type RecordingProofSurface = "browser" | "computer" | "device";

export interface RecordingProofCheckpoint {
  readonly title: string;
  readonly status: RecordingProofCheckpointStatus;
  readonly offsetMs: number;
  readonly detail?: string;
}

export interface RecordingProofReference {
  readonly attachmentId: string;
  readonly mimeType: string;
  readonly surface?: RecordingProofSurface;
  readonly title?: string;
  readonly sizeBytes?: number;
  readonly durationMs?: number;
  readonly width?: number;
  readonly height?: number;
  readonly checkpoints: ReadonlyArray<RecordingProofCheckpoint>;
}

function readPositiveInt(value: unknown, max: number): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= max
    ? value
    : undefined;
}

function readNonNegativeInt(value: unknown, max: number): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max
    ? value
    : undefined;
}

function readCheckpoints(value: unknown): ReadonlyArray<RecordingProofCheckpoint> | undefined {
  if (!Array.isArray(value) || value.length > RECORDING_PROOF_MAX_CHECKPOINTS) return undefined;
  const checkpoints: RecordingProofCheckpoint[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const record = entry as Record<string, unknown>;
    const title =
      typeof record.title === "string"
        ? record.title.trim().slice(0, RECORDING_PROOF_MAX_TITLE_LENGTH)
        : "";
    const status =
      record.status === "passed" || record.status === "failed" ? record.status : undefined;
    const offsetMs = readNonNegativeInt(record.offsetMs, 24 * 60 * 60 * 1000);
    if (!title || status === undefined || offsetMs === undefined) return undefined;
    const detail =
      typeof record.detail === "string"
        ? record.detail.trim().slice(0, RECORDING_PROOF_MAX_DETAIL_LENGTH)
        : "";
    checkpoints.push({
      title,
      status,
      offsetMs,
      ...(detail.length > 0 ? { detail } : {}),
    });
  }
  return checkpoints;
}

export function readRecordingProofReference(value: unknown): RecordingProofReference | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const attachmentId = typeof record.attachmentId === "string" ? record.attachmentId.trim() : "";
  const mimeType = typeof record.mimeType === "string" ? record.mimeType.trim() : "";
  const title =
    typeof record.title === "string"
      ? record.title.trim().slice(0, RECORDING_PROOF_MAX_TITLE_LENGTH)
      : "";
  if (
    attachmentId.length === 0 ||
    attachmentId.length > 256 ||
    !mimeType.startsWith("video/") ||
    mimeType.length > 64
  ) {
    return undefined;
  }
  const checkpoints = record.checkpoints === undefined ? [] : readCheckpoints(record.checkpoints);
  if (checkpoints === undefined) return undefined;
  const sizeBytes = readPositiveInt(record.sizeBytes, 512 * 1024 * 1024);
  const durationMs = readNonNegativeInt(record.durationMs, 24 * 60 * 60 * 1000);
  const width = readPositiveInt(record.width, 16_384);
  const height = readPositiveInt(record.height, 16_384);
  const surface =
    record.surface === "browser" || record.surface === "computer" || record.surface === "device"
      ? record.surface
      : undefined;
  return {
    attachmentId,
    mimeType,
    ...(surface === undefined ? {} : { surface }),
    ...(title.length > 0 ? { title } : {}),
    ...(sizeBytes === undefined ? {} : { sizeBytes }),
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    checkpoints,
  };
}

export function recordingProofReferencesEqual(
  left: RecordingProofReference,
  right: RecordingProofReference,
): boolean {
  return (
    left.attachmentId === right.attachmentId &&
    left.mimeType === right.mimeType &&
    left.surface === right.surface &&
    left.title === right.title &&
    left.sizeBytes === right.sizeBytes &&
    left.durationMs === right.durationMs &&
    left.width === right.width &&
    left.height === right.height &&
    left.checkpoints.length === right.checkpoints.length &&
    left.checkpoints.every((cp, index) => {
      const other = right.checkpoints[index];
      return (
        other !== undefined &&
        cp.title === other.title &&
        cp.status === other.status &&
        cp.offsetMs === other.offsetMs &&
        cp.detail === other.detail
      );
    })
  );
}

export function formatRecordingProofDuration(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function summarizeRecordingProofCheckpoints(
  checkpoints: ReadonlyArray<RecordingProofCheckpoint>,
): { readonly totalCount: number; readonly passedCount: number; readonly failedCount: number } {
  let failedCount = 0;
  for (const cp of checkpoints) {
    if (cp.status === "failed") failedCount += 1;
  }
  const totalCount = checkpoints.length;
  return { totalCount, passedCount: totalCount - failedCount, failedCount };
}

export function recordingProofFileName(title: string | undefined, mimeType: string): string {
  const slug = (title ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  const ext = mimeType.startsWith("video/mp4") ? "mp4" : "webm";
  return `${slug || "recording-proof"}.${ext}`;
}
