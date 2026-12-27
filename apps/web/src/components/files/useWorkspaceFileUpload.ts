import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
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
import { msg } from "gt-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { toastManager } from "~/components/ui/toast";
import { useStableCallback } from "~/hooks/useStableCallback";
import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope, readPreparedConnection, useEnvironmentScope } from "~/state/session";

const UPLOAD_STALL_TIMEOUT_MS = 5 * 60_000;

function streamFileOverXhr(input: {
  readonly url: string;
  readonly source: File;
  readonly mimeType: string;
  readonly signal: AbortSignal;
  readonly onProgress: (uploadedBytes: number) => void;
}): Promise<void> {
  if (input.signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  const xhr = new XMLHttpRequest();
  return new Promise<void>((resolve, reject) => {
    xhr.open("POST", input.url, true);
    xhr.timeout = UPLOAD_STALL_TIMEOUT_MS;
    xhr.setRequestHeader("Content-Type", input.mimeType);
    const startedAt = performance.now();
    xhr.upload.addEventListener("progress", (event) => {
      xhr.timeout = Math.ceil(performance.now() - startedAt) + UPLOAD_STALL_TIMEOUT_MS;
      if (event.lengthComputable) {
        input.onProgress(event.loaded);
      }
    });
    xhr.addEventListener("load", () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
        return;
      }
      const responseDetail = xhr.responseText?.trim();
      reject(
        new Error(
          responseDetail && responseDetail.length > 0
            ? responseDetail
            : m(msg("Upload rejected ({status}).", { status: xhr.status })),
        ),
      );
    });
    xhr.addEventListener("error", () => reject(new Error(m(msg("Upload failed.")))));
    xhr.addEventListener("timeout", () => reject(new Error(m(msg("Upload timed out.")))));
    xhr.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    input.signal.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(input.source);
  });
}

function readTailscalePeerFlag(environmentId: EnvironmentId): boolean | undefined {
  return appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.environment
    .capabilities.fileAttachments?.tailscalePeer;
}

function buildUploadController(
  environmentId: EnvironmentId,
  cwd: string,
  onSettled: (summary: WorkspaceUploadSettledSummary) => void,
) {
  return createWorkspaceUploadController<File>({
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
      if (result._tag === "Failure") {
        throw squashAtomCommandFailure(result);
      }
      return result.value;
    },
    resolveUploadUrl: (relativeUrl) => {
      if (!readEnvironmentScope(environmentId, AuthFilesystemWriteScope)) return null;
      const connection = readPreparedConnection(environmentId);
      return connection ? resolveAssetUrl(connection.httpBaseUrl, relativeUrl) : null;
    },
    transport: ({ url, source, mimeType, signal, onProgress }) =>
      streamFileOverXhr({ url, source, mimeType, signal, onProgress }),
    onBatchSettled: (summary) => {
      if (summary.completedPaths.length > 0) {
        void runAtomCommand(
          appAtomRegistry,
          projectEnvironment.notifyUploadedFiles,
          { environmentId, input: { cwd, relativePaths: summary.completedPaths } },
          { reportFailure: false, reportDefect: false },
        );
      }
      if (summary.skippedGitCount > 0) {
        toastManager.add({
          type: "info",
          title: m(msg("Skipped Git metadata")),
          description: skippedGitEntriesNotice(summary.skippedGitCount, m),
        });
      }
      onSettled(summary);
    },
  });
}

export function useWorkspaceFileUpload(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly hostFolder: boolean;
  readonly onBatchSettled: (summary: WorkspaceUploadSettledSummary) => void;
}) {
  const hasWriteScope = useEnvironmentScope(input.environmentId, AuthFilesystemWriteScope);
  const canWriteFiles = hasWriteScope && !input.hostFolder;
  const onSettledStable = useStableCallback(input.onBatchSettled);
  const workspaceKey = `${input.environmentId}\u0000${input.cwd}`;
  const [controllerEntry, setControllerEntry] = useState(() => ({
    key: workspaceKey,
    controller: buildUploadController(input.environmentId, input.cwd, onSettledStable),
  }));

  let activeController = controllerEntry.controller;
  if (controllerEntry.key !== workspaceKey) {
    controllerEntry.controller.dispose();
    activeController = buildUploadController(input.environmentId, input.cwd, onSettledStable);
    setControllerEntry({ key: workspaceKey, controller: activeController });
  }

  const controllerRef = useRef(activeController);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disposes the active upload controller and aborts in-flight HTTP streams when unmounting
  useEffect(() => {
    controllerRef.current = activeController;
    return () => {
      activeController.dispose();
    };
  }, [activeController]);

  const batch: WorkspaceUploadBatchSnapshot<File> | null = useSyncExternalStore(
    activeController.subscribe,
    activeController.getSnapshot,
    activeController.getSnapshot,
  );

  const enqueueToController = (
    targetController: ReturnType<typeof buildUploadController>,
    targetEnvironmentId: EnvironmentId,
    candidates: ReadonlyArray<WorkspaceUploadCandidate<File>>,
    targetDirectory: string,
    extraSkippedGitCount: number = 0,
    unreadablePaths: ReadonlyArray<string> = [],
  ) => {
    if (!canWriteFiles || targetController.isDisposed()) return;
    const connection = readPreparedConnection(targetEnvironmentId);
    const maxUploadBytes = workspaceUploadMaxBytes(
      connection,
      readTailscalePeerFlag(targetEnvironmentId),
    );
    const prepared = prepareWorkspaceUploadCandidates({
      candidates,
      targetDirectory,
      maxUploadBytes,
      extraSkippedGitCount,
      resolve: m,
    });
    const allErrors = [
      ...unreadablePaths.map((path) => `${path}: ${m(msg("Upload failed."))}`),
      ...prepared.rejectedErrors.map((item) => item.reason),
    ];
    for (const reason of allErrors.slice(0, 3)) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not upload file")),
        description: reason,
      });
    }
    if (allErrors.length > 3) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not upload some files")),
        description: m(
          msg(
            "{count, plural, one {{count} more file could not be uploaded.} other {{count} more files could not be uploaded.}}",
            { count: allErrors.length - 3 },
          ),
        ),
      });
    }
    targetController.enqueue(prepared);
  };

  const enqueueCandidates = useStableCallback(
    (
      candidates: ReadonlyArray<WorkspaceUploadCandidate<File>>,
      targetDirectory: string,
      extraSkippedGitCount: number = 0,
      unreadablePaths: ReadonlyArray<string> = [],
    ) => {
      enqueueToController(
        controllerRef.current,
        input.environmentId,
        candidates,
        targetDirectory,
        extraSkippedGitCount,
        unreadablePaths,
      );
    },
  );

  const beginDrop = useStableCallback((targetDirectory: string) => {
    const capturedController = controllerRef.current;
    const capturedEnvironmentId = input.environmentId;
    return (extracted: {
      readonly candidates: ReadonlyArray<WorkspaceUploadCandidate<File>>;
      readonly skippedGitCount: number;
      readonly unreadablePaths: ReadonlyArray<string>;
    }) => {
      enqueueToController(
        capturedController,
        capturedEnvironmentId,
        extracted.candidates,
        targetDirectory,
        extracted.skippedGitCount,
        extracted.unreadablePaths,
      );
    };
  });

  const resolveConflict = useStableCallback((resolution: WorkspaceUploadConflictResolution) => {
    controllerRef.current.resolveConflict(resolution);
  });

  const cancel = useStableCallback(() => {
    controllerRef.current.cancel();
  });

  const retryFailed = useStableCallback(() => {
    controllerRef.current.retryFailed();
  });

  const dismiss = useStableCallback(() => {
    controllerRef.current.dismiss();
  });

  return {
    canWriteFiles,
    batch,
    enqueueCandidates,
    beginDrop,
    resolveConflict,
    cancel,
    retryFailed,
    dismiss,
  };
}
