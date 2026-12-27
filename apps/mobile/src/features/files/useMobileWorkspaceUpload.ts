import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { resolveFilesystemWriteAccess } from "@t3tools/client-runtime/state/filesystem";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  createWorkspaceUploadController,
  prepareWorkspaceUploadCandidates,
  skippedGitEntriesNotice,
  workspaceUploadMaxBytes,
  type WorkspaceUploadBatchSnapshot,
  type WorkspaceUploadCandidate,
  type WorkspaceUploadConflictResolution,
  type WorkspaceUploadSettledSummary,
} from "@t3tools/client-runtime/state/workspace-uploads";
import { AuthFilesystemWriteScope, type EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { msg } from "gt-react-native";
import { useEffect, useState, useSyncExternalStore } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { removeTemporaryCapture } from "../../lib/composerImages";
import { beginForegroundHandoff } from "../../lib/foreground-handoff";
import { useStableCallback } from "../../lib/useStableCallback";
import { appAtomRegistry } from "../../state/atom-registry";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentSession, readEnvironmentScope } from "../../state/session";

export interface MobileWorkspaceUploadSource {
  readonly uri: string;
  readonly temporaryCopy: boolean;
}

const RETRYABLE_UPLOAD_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

async function streamMobileFileUpload(input: {
  readonly environmentId: EnvironmentId;
  readonly url: string;
  readonly source: MobileWorkspaceUploadSource;
  readonly mimeType: string;
  readonly relativePath: string;
  readonly signal: AbortSignal;
  readonly onProgress: (uploadedBytes: number) => void;
}): Promise<void> {
  if (input.signal.aborted) throw new DOMException("Aborted", "AbortError");
  if (!readEnvironmentScope(input.environmentId, AuthFilesystemWriteScope)) {
    throw new Error(m(msg("This connection cannot write workspace files.")));
  }
  const { File, FileMode, UploadType } = await import("expo-file-system");
  const file = new File(input.source.uri);
  let result: Awaited<ReturnType<typeof file.upload>>;
  try {
    result = await file.upload(input.url, {
      httpMethod: "POST",
      uploadType: UploadType.BINARY_CONTENT,
      headers: { "Content-Type": input.mimeType },
      signal: input.signal,
      onProgress: ({ bytesSent }) => input.onProgress(Number(bytesSent)),
    });
  } catch (cause) {
    if (input.signal.aborted || !file.exists) throw cause;
    try {
      file.open(FileMode.ReadOnly).close();
    } catch {
      throw cause;
    }
    throw new ConnectionTransientError({
      reason: "transport",
      detail: cause instanceof Error ? cause.message : String(cause),
    });
  }
  if (result.status < 200 || result.status >= 300) {
    const fileName = input.relativePath.split("/").at(-1) ?? input.relativePath;
    const responseBody = typeof result.body === "string" ? result.body.trim() : "";
    const detail =
      responseBody.length > 0
        ? responseBody
        : m(
            msg("Upload failed for ''{name}'' ({status}).", {
              name: fileName,
              status: String(result.status),
            }),
          );
    if (RETRYABLE_UPLOAD_STATUSES.has(result.status)) {
      throw new ConnectionTransientError({
        reason: "remote-unavailable",
        httpStatus: result.status,
        detail,
      });
    }
    throw new Error(detail);
  }
}

function readMobileMaxUploadBytes(environmentId: EnvironmentId): number {
  const connection = Option.getOrNull(
    appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
  );
  const tailscalePeer = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))
    ?.environment.capabilities.fileAttachments?.tailscalePeer;
  return workspaceUploadMaxBytes(connection, tailscalePeer);
}

function buildMobileController(
  environmentId: EnvironmentId,
  cwd: string,
  onSettled: (summary: WorkspaceUploadSettledSummary) => void,
) {
  return createWorkspaceUploadController<MobileWorkspaceUploadSource>({
    environmentId,
    cwd,
    resolveMessage: m,
    createUploadUrl: async (input) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        projectEnvironment.createUploadUrl,
        { environmentId, input },
        { reportFailure: false, reportDefect: false },
      );
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      return result.value;
    },
    resolveUploadUrl: (relativeUrl) => {
      if (!readEnvironmentScope(environmentId, AuthFilesystemWriteScope)) return null;
      const connection = appAtomRegistry.get(
        environmentSession.preparedConnectionValueAtom(environmentId),
      );
      return Option.isNone(connection)
        ? null
        : resolveAssetUrl(connection.value.httpBaseUrl, relativeUrl);
    },
    transport: ({ url, source, mimeType, relativePath, signal, onProgress }) =>
      streamMobileFileUpload({
        environmentId,
        url,
        source,
        mimeType,
        relativePath,
        signal,
        onProgress,
      }),
    onReleaseSources: (sources) => {
      for (const source of sources) {
        if (source.temporaryCopy) void removeTemporaryCapture(source.uri);
      }
    },
    onBatchSettled: (summary) => {
      if (summary.completedPaths.length > 0) {
        void runAtomCommand(
          appAtomRegistry,
          projectEnvironment.notifyUploadedFiles,
          { environmentId, input: { cwd, relativePaths: summary.completedPaths } },
          { reportFailure: false, reportDefect: false },
        );
        for (const overwrittenPath of summary.overwrittenPaths) {
          appAtomRegistry.refresh(
            projectEnvironment.readFile({
              environmentId,
              input: { cwd, relativePath: overwrittenPath },
            }),
          );
        }
      }
      if (summary.skippedGitCount > 0) {
        Dialog.alert(
          m(msg("Skipped Git metadata")),
          skippedGitEntriesNotice(summary.skippedGitCount, m),
        );
      }
      onSettled(summary);
    },
  });
}

async function pickMobileDocumentCandidates(): Promise<ReadonlyArray<
  WorkspaceUploadCandidate<MobileWorkspaceUploadSource>
> | null> {
  const { getDocumentAsync } = await import("expo-document-picker");
  const endHandoff = beginForegroundHandoff();
  let result: Awaited<ReturnType<typeof getDocumentAsync>>;
  try {
    result = await getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
  } catch (cause) {
    Dialog.alert(
      m(msg("Could not upload file")),
      errorDisplayMessage(cause, m) ?? m(msg("Could not open the file picker.")),
    );
    return null;
  } finally {
    endHandoff();
  }
  if (result.canceled) return null;
  const { File } = await import("expo-file-system");
  return result.assets.map((asset) => {
    let measuredSize = asset.size ?? 0;
    try {
      const sizeOnDisk = new File(asset.uri).size;
      if (typeof sizeOnDisk === "number" && Number.isFinite(sizeOnDisk)) measuredSize = sizeOnDisk;
    } catch {
      // Keep picker-reported size if stat is unavailable.
    }
    return {
      relativePath: asset.name.trim().length > 0 ? asset.name : "file",
      sizeBytes: measuredSize,
      mimeType: asset.mimeType || "application/octet-stream",
      source: { uri: asset.uri, temporaryCopy: true },
    };
  });
}

async function pickMobilePhotoCandidates(): Promise<ReadonlyArray<
  WorkspaceUploadCandidate<MobileWorkspaceUploadSource>
> | null> {
  const endHandoff = beginForegroundHandoff();
  let result: Awaited<ReturnType<typeof import("expo-image-picker").launchImageLibraryAsync>>;
  try {
    const imagePicker = await import("expo-image-picker");
    result = await imagePicker.launchImageLibraryAsync({
      mediaTypes: ["images", "videos"],
      allowsMultipleSelection: true,
      base64: false,
      quality: 1,
      shouldDownloadFromNetwork: true,
    });
  } catch (cause) {
    Dialog.alert(
      m(msg("Could not upload file")),
      errorDisplayMessage(cause, m) ?? m(msg("Could not open the photo library.")),
    );
    return null;
  } finally {
    endHandoff();
  }
  if (result.canceled) return null;
  const { File } = await import("expo-file-system");
  return result.assets.map((asset, index) => {
    let measuredSize = asset.fileSize ?? 0;
    let fallbackFileName = "";
    let fallbackMime = "";
    try {
      const file = new File(asset.uri);
      if (typeof file.size === "number" && Number.isFinite(file.size)) measuredSize = file.size;
      fallbackFileName = file.name;
      fallbackMime = file.type;
    } catch {
      // Keep picker metadata if File inspection fails.
    }
    const defaultName =
      asset.type === "video" ? `video-${index + 1}.mp4` : `photo-${index + 1}.jpg`;
    return {
      relativePath: asset.fileName?.trim() || fallbackFileName || defaultName,
      sizeBytes: measuredSize,
      mimeType: asset.mimeType || fallbackMime || "application/octet-stream",
      source: { uri: asset.uri, temporaryCopy: false },
    };
  });
}

export function useMobileWorkspaceUpload(input: {
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
  readonly defaultTargetDirectory?: string;
  readonly onBatchSettled: (summary: WorkspaceUploadSettledSummary) => void;
}) {
  const sessionQuery = useEnvironmentQuery(
    input.environmentId !== null ? environmentSession.sessionStateAtom(input.environmentId) : null,
  );
  const { canWriteFiles } = resolveFilesystemWriteAccess({
    session: sessionQuery.data,
    sessionError: sessionQuery.error,
  });
  const enabled = canWriteFiles && input.environmentId !== null && input.cwd !== null;
  const onSettledStable = useStableCallback(input.onBatchSettled);

  const workspaceKey =
    input.environmentId !== null && input.cwd !== null
      ? `${input.environmentId}\u0000${input.cwd}`
      : "";
  const [entry, setEntry] = useState(() => ({
    key: workspaceKey,
    controller:
      input.environmentId !== null && input.cwd !== null
        ? buildMobileController(input.environmentId, input.cwd, onSettledStable)
        : null,
  }));

  let activeController = entry.controller;
  if (entry.key !== workspaceKey) {
    entry.controller?.dispose();
    activeController =
      input.environmentId !== null && input.cwd !== null
        ? buildMobileController(input.environmentId, input.cwd, onSettledStable)
        : null;
    setEntry({ key: workspaceKey, controller: activeController });
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disposes the upload controller and cancels active transfers on unmount
  useEffect(() => () => activeController?.dispose(), [activeController]);

  const batch: WorkspaceUploadBatchSnapshot<MobileWorkspaceUploadSource> | null =
    useSyncExternalStore(
      (listener) => activeController?.subscribe(listener) ?? (() => {}),
      () => activeController?.getSnapshot() ?? null,
      () => activeController?.getSnapshot() ?? null,
    );

  const resolveTargetDirectory = (targetDirectory: string): string =>
    [input.defaultTargetDirectory, targetDirectory].filter(Boolean).join("/");

  const enqueueCandidates = (
    targetController: ReturnType<typeof buildMobileController> | null,
    targetEnvironmentId: EnvironmentId | null,
    candidates: ReadonlyArray<WorkspaceUploadCandidate<MobileWorkspaceUploadSource>>,
    targetDirectory: string,
  ) => {
    if (
      !enabled ||
      !targetController ||
      targetController.isDisposed() ||
      targetEnvironmentId === null
    ) {
      for (const item of candidates) {
        if (item.source.temporaryCopy) void removeTemporaryCapture(item.source.uri);
      }
      return;
    }
    const prepared = prepareWorkspaceUploadCandidates({
      candidates,
      targetDirectory: resolveTargetDirectory(targetDirectory),
      maxUploadBytes: readMobileMaxUploadBytes(targetEnvironmentId),
      resolve: m,
    });
    const acceptedSources = new Set(prepared.accepted.map((item) => item.source));
    for (const item of candidates) {
      if (!acceptedSources.has(item.source) && item.source.temporaryCopy) {
        void removeTemporaryCapture(item.source.uri);
      }
    }
    if (prepared.rejectedErrors.length > 0) {
      Dialog.alert(
        m(msg("Could not upload file")),
        prepared.rejectedErrors
          .map((item) => item.reason)
          .slice(0, 3)
          .join("\n"),
      );
    }
    targetController.enqueue(prepared);
  };

  return {
    canWriteFiles: enabled,
    batch,
    chooseFiles: (targetDirectory: string) => {
      if (!enabled) return;
      const capturedController = activeController;
      const capturedEnvId = input.environmentId;
      void pickMobileDocumentCandidates().then((picked) => {
        if (picked) enqueueCandidates(capturedController, capturedEnvId, picked, targetDirectory);
      });
    },
    choosePhotos: (targetDirectory: string) => {
      if (!enabled) return;
      const capturedController = activeController;
      const capturedEnvId = input.environmentId;
      void pickMobilePhotoCandidates().then((picked) => {
        if (picked) enqueueCandidates(capturedController, capturedEnvId, picked, targetDirectory);
      });
    },
    resolveConflict: (resolution: WorkspaceUploadConflictResolution) =>
      activeController?.resolveConflict(resolution),
    cancel: () => activeController?.cancel(),
    retryFailed: () => activeController?.retryFailed(),
    dismiss: () => activeController?.dismiss(),
  };
}
