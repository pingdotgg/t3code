// @effect-diagnostics nodeBuiltinImport:off -- O_NOFOLLOW tail reads and read-only SQLite lookups require Node fs and sqlite APIs.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeStringDecoder from "node:string_decoder";

import type { AntigravityRuntimeState } from "../antigravityCliRuntime/antigravityCliRuntime.ts";
import {
  antigravityManagedPath,
  antigravityProfileRoot,
} from "../../provider/acp/AntigravityProfilePaths.ts";
import {
  createTranscriptEvaluator,
  evaluateTranscriptLines,
  extractTranscriptLineTimestampMs,
  isSafeNativeThreadId,
  sanitizeClaudeProjectDir,
  targetWindowFloorMs,
  type MessageReadTarget,
  type SupportedReadCheckDriver,
  type TranscriptEvaluation,
} from "./messageReadCheck.logic.ts";

const DEFAULT_TAIL_WINDOWS_BYTES = [256 * 1024, 2 * 1024 * 1024, 8 * 1024 * 1024] as const;
const DEFAULT_CHUNK_SIZE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_SCAN_BYTES = 64 * 1024 * 1024;
const MAX_CODEX_SESSION_DAY_DIRS = 64;
const CODEX_STATE_DATABASE = "state_5.sqlite";

export type TranscriptPathResult =
  | { readonly kind: "found"; readonly filePath: string }
  | { readonly kind: "notYetCreated" }
  | { readonly kind: "unreadable" };

export type TranscriptFileEvaluationResult =
  | { readonly kind: "evaluated"; readonly evaluation: TranscriptEvaluation }
  | { readonly kind: "notYetCreated" }
  | { readonly kind: "unreadable" };

export interface TailReadLimits {
  readonly tailWindowsBytes?: ReadonlyArray<number>;
  readonly chunkSizeBytes?: number;
  readonly maxScanBytes?: number;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

function isWithinDirectory(rootRealPath: string, candidateRealPath: string): boolean {
  const relative = NodePath.relative(rootRealPath, candidateRealPath);
  return relative.length > 0 && !relative.startsWith("..") && !NodePath.isAbsolute(relative);
}

type FileCheckResult = "found" | "missing" | "unsafe";

async function checkSafeRegularFileWithin(
  rootRealPath: string,
  filePath: string,
): Promise<FileCheckResult> {
  let info: NodeFS.Stats;
  try {
    info = await NodeFSP.lstat(filePath);
  } catch (error) {
    return errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR" ? "missing" : "unsafe";
  }
  if (info.isSymbolicLink() || !info.isFile()) return "unsafe";
  const realFile = await NodeFSP.realpath(filePath).catch(() => undefined);
  if (realFile === undefined || !isWithinDirectory(rootRealPath, realFile)) return "unsafe";
  return "found";
}

async function isMissingAtPath(filePath: string): Promise<boolean> {
  try {
    await NodeFSP.lstat(filePath);
    return false;
  } catch (error) {
    const code = errorCode(error);
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

export async function resolveAntigravityTranscriptPath(
  runtimeState: AntigravityRuntimeState,
  nativeThreadId: string,
): Promise<TranscriptPathResult> {
  if (!isSafeNativeThreadId(nativeThreadId)) return { kind: "unreadable" };
  const profileRoot = await antigravityProfileRoot(runtimeState.root);
  if (profileRoot === undefined) return { kind: "unreadable" };

  const baseSegments = [
    runtimeState.appFolder,
    "brain",
    nativeThreadId,
    ".system_generated",
    "logs",
  ] as const;

  // Prefer transcript_full.jsonl because compact transcript.jsonl frequently truncates USER_INPUT content.
  for (const filename of ["transcript_full.jsonl", "transcript.jsonl"] as const) {
    const managed = await antigravityManagedPath(profileRoot, [...baseSegments, filename], "file");
    if (managed !== undefined) {
      return { kind: "found", filePath: managed.path };
    }
    const literalPath = NodePath.join(profileRoot, ...baseSegments, filename);
    if (!(await isMissingAtPath(literalPath))) {
      return { kind: "unreadable" };
    }
  }

  const appDir = await antigravityManagedPath(profileRoot, [runtimeState.appFolder], "directory");
  return appDir === undefined ? { kind: "unreadable" } : { kind: "notYetCreated" };
}

export async function resolveClaudeTranscriptPath(
  claudeHomePath: string,
  nativeThreadId: string,
  cwd: string | undefined,
): Promise<TranscriptPathResult> {
  if (!isSafeNativeThreadId(nativeThreadId)) return { kind: "unreadable" };
  const claudeHomeReal = await NodeFSP.realpath(claudeHomePath).catch(() => undefined);
  if (claudeHomeReal === undefined) return { kind: "unreadable" };

  const projectsDir = NodePath.join(claudeHomeReal, "projects");
  try {
    const info = await NodeFSP.stat(projectsDir);
    if (!info.isDirectory()) return { kind: "unreadable" };
  } catch (error) {
    return errorCode(error) === "ENOENT" ? { kind: "notYetCreated" } : { kind: "unreadable" };
  }

  const projectsDirReal = await NodeFSP.realpath(projectsDir).catch(() => undefined);
  if (projectsDirReal === undefined) return { kind: "unreadable" };

  const filename = `${nativeThreadId}.jsonl`;
  const triedDirs = new Set<string>();

  if (cwd !== undefined && cwd.trim().length > 0) {
    const cwdCandidates = [cwd];
    const realCwd = await NodeFSP.realpath(cwd).catch(() => undefined);
    if (realCwd !== undefined && realCwd !== cwd) cwdCandidates.push(realCwd);

    for (const candidateCwd of cwdCandidates) {
      const sanitized = sanitizeClaudeProjectDir(candidateCwd);
      if (triedDirs.has(sanitized)) continue;
      triedDirs.add(sanitized);
      const candidatePath = NodePath.join(projectsDirReal, sanitized, filename);
      const check = await checkSafeRegularFileWithin(projectsDirReal, candidatePath);
      if (check === "found") return { kind: "found", filePath: candidatePath };
      if (check === "unsafe") return { kind: "unreadable" };
    }
  }

  let entries: Array<NodeFS.Dirent>;
  try {
    entries = await NodeFSP.readdir(projectsDirReal, { withFileTypes: true });
  } catch {
    return { kind: "unreadable" };
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || triedDirs.has(entry.name)) continue;
    const candidatePath = NodePath.join(projectsDirReal, entry.name, filename);
    const check = await checkSafeRegularFileWithin(projectsDirReal, candidatePath);
    if (check === "found") return { kind: "found", filePath: candidatePath };
    if (check === "unsafe") return { kind: "unreadable" };
  }

  return { kind: "notYetCreated" };
}

function readCodexRolloutPathFromSqlite(
  databasePath: string,
  nativeThreadId: string,
): string | undefined {
  try {
    const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
    try {
      database.exec("PRAGMA busy_timeout = 100");
      const row = database
        .prepare("SELECT rollout_path FROM threads WHERE id = ? LIMIT 1")
        .get(nativeThreadId) as { readonly rollout_path?: unknown } | undefined;
      return typeof row?.rollout_path === "string" && row.rollout_path.trim().length > 0
        ? row.rollout_path.trim()
        : undefined;
    } finally {
      database.close();
    }
  } catch {
    return undefined;
  }
}

async function listSortedDescending(directory: string): Promise<ReadonlyArray<string>> {
  try {
    const names = await NodeFSP.readdir(directory);
    return names.toSorted().toReversed();
  } catch {
    return [];
  }
}

function matchesCodexRolloutFilename(filename: string, nativeThreadId: string): boolean {
  if (!filename.endsWith(".jsonl")) return false;
  return filename.endsWith(`-${nativeThreadId}.jsonl`) || filename.includes(`-${nativeThreadId}_`);
}

export async function resolveCodexTranscriptPath(
  sharedHomePath: string,
  nativeThreadId: string,
): Promise<TranscriptPathResult> {
  if (!isSafeNativeThreadId(nativeThreadId)) return { kind: "unreadable" };
  const sharedHomeReal = await NodeFSP.realpath(sharedHomePath).catch(() => undefined);
  if (sharedHomeReal === undefined) return { kind: "unreadable" };

  const sqliteRolloutPath = readCodexRolloutPathFromSqlite(
    NodePath.join(sharedHomeReal, CODEX_STATE_DATABASE),
    nativeThreadId,
  );
  if (sqliteRolloutPath !== undefined) {
    const check = await checkSafeRegularFileWithin(sharedHomeReal, sqliteRolloutPath);
    if (check === "found") return { kind: "found", filePath: sqliteRolloutPath };
    if (check === "unsafe") return { kind: "unreadable" };
  }

  const sessionsDir = NodePath.join(sharedHomeReal, "sessions");
  try {
    const info = await NodeFSP.stat(sessionsDir);
    if (!info.isDirectory()) return { kind: "unreadable" };
  } catch (error) {
    return errorCode(error) === "ENOENT" ? { kind: "notYetCreated" } : { kind: "unreadable" };
  }

  let dayDirsVisited = 0;
  for (const year of await listSortedDescending(sessionsDir)) {
    const yearDir = NodePath.join(sessionsDir, year);
    for (const month of await listSortedDescending(yearDir)) {
      const monthDir = NodePath.join(yearDir, month);
      for (const day of await listSortedDescending(monthDir)) {
        if (dayDirsVisited >= MAX_CODEX_SESSION_DAY_DIRS) {
          return { kind: "notYetCreated" };
        }
        dayDirsVisited += 1;
        const dayDir = NodePath.join(monthDir, day);
        for (const entry of await listSortedDescending(dayDir)) {
          if (!matchesCodexRolloutFilename(entry, nativeThreadId)) continue;
          const candidatePath = NodePath.join(dayDir, entry);
          const check = await checkSafeRegularFileWithin(sharedHomeReal, candidatePath);
          if (check === "found") return { kind: "found", filePath: candidatePath };
          if (check === "unsafe") return { kind: "unreadable" };
        }
      }
    }
  }

  return { kind: "notYetCreated" };
}

function allTargetsRead(evaluation: TranscriptEvaluation): boolean {
  if (evaluation.results.size === 0) return true;
  for (const status of evaluation.results.values()) {
    if (status !== "read") return false;
  }
  return true;
}

async function readRangeUtf8(
  handle: NodeFSP.FileHandle,
  start: number,
  length: number,
): Promise<string> {
  if (length <= 0) return "";
  const buffer = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await handle.read(
      buffer,
      totalRead,
      length - totalRead,
      start + totalRead,
    );
    if (bytesRead === 0) break;
    totalRead += bytesRead;
  }
  return buffer.toString("utf8", 0, totalRead);
}

function earliestTimestampInChunk(
  driver: SupportedReadCheckDriver,
  chunkText: string,
  dropFirstLine: boolean,
): number | null {
  let content = chunkText;
  if (dropFirstLine) {
    const firstNewline = content.indexOf("\n");
    if (firstNewline === -1) return null;
    content = content.slice(firstNewline + 1);
  }
  let earliest: number | null = null;
  for (const line of content.split("\n")) {
    const ts = extractTranscriptLineTimestampMs(driver, line);
    if (ts !== null && (earliest === null || ts < earliest)) {
      earliest = ts;
    }
  }
  return earliest;
}

export async function readAndEvaluateTranscriptFile(
  driver: SupportedReadCheckDriver,
  filePath: string,
  targets: ReadonlyArray<MessageReadTarget>,
  limits?: TailReadLimits,
): Promise<TranscriptFileEvaluationResult> {
  if (targets.length === 0) {
    return { kind: "evaluated", evaluation: evaluateTranscriptLines(driver, [], targets) };
  }

  let handle: NodeFSP.FileHandle;
  try {
    handle = await NodeFSP.open(
      filePath,
      NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
    );
  } catch (error) {
    return errorCode(error) === "ENOENT" ? { kind: "notYetCreated" } : { kind: "unreadable" };
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { kind: "unreadable" };
    if (stat.size === 0) {
      return { kind: "evaluated", evaluation: evaluateTranscriptLines(driver, [], targets) };
    }

    const tailWindows = limits?.tailWindowsBytes ?? DEFAULT_TAIL_WINDOWS_BYTES;
    const chunkSize = limits?.chunkSizeBytes ?? DEFAULT_CHUNK_SIZE_BYTES;
    const maxScanBytes = limits?.maxScanBytes ?? DEFAULT_MAX_SCAN_BYTES;
    const earliestFloorMs = Math.min(
      ...targets.map((target) => targetWindowFloorMs(target.createdAtMs)),
    );

    let largestTailCap = 0;
    for (const cap of tailWindows) {
      const effectiveCap = Math.min(cap, maxScanBytes);
      largestTailCap = Math.max(largestTailCap, effectiveCap);
      const start = Math.max(0, stat.size - effectiveCap);
      const text = await readRangeUtf8(handle, start, stat.size - start);
      let slice = text;
      if (start > 0) {
        const firstNewline = slice.indexOf("\n");
        if (firstNewline === -1) {
          if (effectiveCap >= maxScanBytes) {
            return { kind: "evaluated", evaluation: evaluateTranscriptLines(driver, [], targets) };
          }
          continue;
        }
        slice = slice.slice(firstNewline + 1);
      }

      const evaluation = evaluateTranscriptLines(driver, slice.split("\n"), targets);
      if (
        start === 0 ||
        allTargetsRead(evaluation) ||
        (evaluation.earliestTimestampMs !== null &&
          evaluation.earliestTimestampMs < earliestFloorMs)
      ) {
        return { kind: "evaluated", evaluation };
      }
      if (effectiveCap >= maxScanBytes) {
        return { kind: "evaluated", evaluation };
      }
    }

    const minOffset = Math.max(0, stat.size - maxScanBytes);
    let scanStart = Math.max(minOffset, stat.size - largestTailCap);
    while (scanStart > minOffset) {
      const chunkStart = Math.max(minOffset, scanStart - chunkSize);
      const chunkText = await readRangeUtf8(handle, chunkStart, scanStart - chunkStart);
      scanStart = chunkStart;
      const chunkEarliest = earliestTimestampInChunk(driver, chunkText, chunkStart > 0);
      if (chunkEarliest !== null && chunkEarliest < earliestFloorMs) {
        break;
      }
    }

    const evaluator = createTranscriptEvaluator(driver, targets);
    const decoder = new NodeStringDecoder.StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(Math.min(chunkSize, stat.size - scanStart));
    let offset = scanStart;
    let carry = "";
    let droppingPartialFirstLine = scanStart > 0;

    while (offset < stat.size) {
      const toRead = Math.min(buffer.length, stat.size - offset);
      const { bytesRead } = await handle.read(buffer, 0, toRead, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
      const decoded = carry + decoder.write(buffer.subarray(0, bytesRead));
      let cursor = 0;
      while (true) {
        const newlineIndex = decoded.indexOf("\n", cursor);
        if (newlineIndex === -1) break;
        if (droppingPartialFirstLine) {
          droppingPartialFirstLine = false;
        } else {
          evaluator.pushLine(decoded.slice(cursor, newlineIndex));
        }
        cursor = newlineIndex + 1;
      }
      carry = decoded.slice(cursor);
    }

    const tail = carry + decoder.end();
    if (!droppingPartialFirstLine && tail.length > 0) {
      evaluator.pushLine(tail);
    }

    return { kind: "evaluated", evaluation: evaluator.finish() };
  } catch {
    return { kind: "unreadable" };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
