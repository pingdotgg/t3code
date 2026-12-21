import type {
  CheckpointScopeId,
  EnvironmentId,
  MessageId,
  OrchestrationV2CheckpointRollbackBlockedReason,
  OrchestrationV2CheckpointScopedRestore,
  OrchestrationV2CheckpointScopedRestorePath,
  OrchestrationV2CheckpointScopedRestoreScope,
  OrchestrationV2PreviewCheckpointRollbackResult,
  OrchestrationV2ThreadProjection,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { rewindFileRestore } from "@t3tools/client-runtime/state/thread-repositories";
import { useAtomValue } from "@effect/atom-react";
import { T, Var, msg, part, plural, useGT, useMessages } from "gt-react";
import { Atom } from "effect/reactivity";
import { useState } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useRightPanelStore } from "~/rightPanelStore";
import { DeviceSetup } from "../device/DeviceSetup";
import { PullRequestThreadDialog } from "../PullRequestThreadDialog";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog } from "../ui/dialog";
import { RefreshIcon } from "../ui/refresh-icon";
import { ScrollArea } from "../ui/scroll-area";
import { Spinner } from "../ui/spinner";
import { WizardPopup } from "../ui/wizard";
import { findRevertCheckpoint } from "@t3tools/client-runtime/state/thread-checkpoints";
import { useDeviceState } from "../../state/device";
import { filesystemEnvironment } from "../../state/filesystem";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { registerChatOverlay } from "./threadOverlayRetention";

/**
 * Open state for overlays the chat view hosts. It lives in atoms rather than
 * ChatView state so opening or closing one renders only its host, not the
 * whole chat chrome. Each entry carries the thread it was opened for; a host
 * shows only its own thread's entry, and leaving that thread's route drops it.
 */
type ThreadOverlayAtom<T> = Atom.Writable<{ readonly threadKey: string; readonly value: T } | null>;

function makeThreadOverlayAtom<T>(label: string): ThreadOverlayAtom<T> {
  const atom = Atom.make<{ readonly threadKey: string; readonly value: T } | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`chat:${label}`),
  );
  registerChatOverlay((shown) => {
    const entry = appAtomRegistry.get(atom);
    if (entry !== null && !shown(entry.threadKey)) closeThreadOverlay(atom);
  });
  return atom;
}

function closeThreadOverlay<T>(atom: ThreadOverlayAtom<T>): void {
  appAtomRegistry.set(atom, null);
}

function useThreadOverlay<T>(atom: ThreadOverlayAtom<T>, threadKey: string | null): T | null {
  const entry = useAtomValue(atom);
  return threadKey !== null && entry?.threadKey === threadKey ? entry.value : null;
}

const pullRequestThreadDialogAtom = makeThreadOverlayAtom<{
  readonly initialReference: string | null;
  readonly key: number;
}>("pull-request-thread-dialog");

export function openPullRequestThreadDialog(threadKey: string, reference?: string): void {
  appAtomRegistry.set(pullRequestThreadDialogAtom, {
    threadKey,
    value: { initialReference: reference ?? null, key: Date.now() },
  });
}

export function PullRequestThreadDialogHost(props: {
  readonly threadKey: string | null;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly cwd: string | null;
  readonly onPrepared: (input: {
    branch: string;
    worktreePath: string | null;
    pullRequestUrl: string;
  }) => Promise<void> | void;
}) {
  const state = useThreadOverlay(pullRequestThreadDialogAtom, props.threadKey);
  if (state === null) return null;
  // A checkout can finish after its dialog was replaced or its route left; ignore it then.
  const isCurrent = () => appAtomRegistry.get(pullRequestThreadDialogAtom)?.value === state;
  return (
    <PullRequestThreadDialog
      key={state.key}
      open
      environmentId={props.environmentId}
      threadId={props.threadId}
      cwd={props.cwd}
      initialReference={state.initialReference}
      onOpenChange={(open) => {
        if (!open && isCurrent()) closeThreadOverlay(pullRequestThreadDialogAtom);
      }}
      onPrepared={(input) => (isCurrent() ? props.onPrepared(input) : undefined)}
    />
  );
}

const deviceSetupDialogAtom = makeThreadOverlayAtom<true>("device-setup-dialog");

export function openDeviceSetupDialog(threadKey: string): void {
  appAtomRegistry.set(deviceSetupDialogAtom, { threadKey, value: true });
}

function DeviceSetupDialogContent(props: { readonly threadRef: ScopedThreadRef }) {
  const { state } = useDeviceState(props.threadRef.environmentId);
  return (
    <DeviceSetup
      environmentId={props.threadRef.environmentId}
      state={state}
      onComplete={() => {
        useRightPanelStore.getState().open(props.threadRef, "device");
        closeThreadOverlay(deviceSetupDialogAtom);
      }}
    />
  );
}

export function DeviceSetupDialogHost(props: {
  readonly threadKey: string | null;
  readonly threadRef: ScopedThreadRef | null;
}) {
  const open = useThreadOverlay(deviceSetupDialogAtom, props.threadKey) !== null;
  const { threadRef } = props;
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeThreadOverlay(deviceSetupDialogAtom);
      }}
    >
      <WizardPopup>
        {open && threadRef ? <DeviceSetupDialogContent threadRef={threadRef} /> : null}
      </WizardPopup>
    </Dialog>
  );
}

const branchRestoreConfirmAtom = makeThreadOverlayAtom<true>("branch-restore-confirm");

export function openBranchRestoreConfirm(threadKey: string): void {
  appAtomRegistry.set(branchRestoreConfirmAtom, { threadKey, value: true });
}

export function BranchRestoreConfirmHost(props: {
  readonly threadKey: string | null;
  readonly threadBranch: string;
  readonly canWriteSourceControl: boolean;
  readonly onConfirm: () => void;
}) {
  const open = useThreadOverlay(branchRestoreConfirmAtom, props.threadKey) !== null;
  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeThreadOverlay(branchRestoreConfirmAtom);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>
              Switch to{" "}
              <code className="font-medium">
                <Var>{props.threadBranch}</Var>
              </code>
              ?
            </T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <T>
              You have uncommitted changes. They'll carry over to the other branch, or block the
              switch if they conflict.
            </T>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            variant="default"
            disabled={!props.canWriteSourceControl}
            onClick={() => {
              closeThreadOverlay(branchRestoreConfirmAtom);
              props.onConfirm();
            }}
          >
            <T>Switch branch</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

interface PendingRevert {
  readonly turnCount: number;
  readonly messageId: MessageId;
}

interface StoredPendingRevert extends PendingRevert {
  readonly instance: number;
}

const EMPTY_SELECTION_OVERRIDES: ReadonlyMap<string, boolean> = new Map();

const BLOCKED_REASON_MESSAGES: Record<OrchestrationV2CheckpointRollbackBlockedReason, string> = {
  "conversation-only": msg("This checkpoint only supports rewinding the conversation."),
  "missing-target-checkpoint": msg(
    "The target checkpoint for this message is missing or incomplete.",
  ),
  "missing-latest-checkpoint": msg(
    "The latest checkpoint is missing or incomplete, so changed files cannot be previewed.",
  ),
  "active-writer": msg("Another active thread is currently running in this workspace."),
  "unsupported-vcs": msg("File preview is unavailable for this version control setup."),
  "unreadable-repositories": msg("Repository changes could not be read for this workspace."),
};

function previewFileKey(scopeId: CheckpointScopeId, path: string): string {
  return `${scopeId}\u0000${path}`;
}

let revertConfirmInstance = 0;

const revertConfirmAtom = makeThreadOverlayAtom<StoredPendingRevert>("revert-confirm");

export function openRevertConfirm(threadKey: string, pending: PendingRevert): void {
  revertConfirmInstance += 1;
  appAtomRegistry.set(revertConfirmAtom, {
    threadKey,
    value: { ...pending, instance: revertConfirmInstance },
  });
}

export function RevertConfirmHost(props: {
  readonly threadKey: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  /** The thread's worktree, which may be a task folder. */
  readonly taskFolderPath: string | null;
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    "checkpoints" | "checkpointScopes"
  > | null;
  readonly worktreePath: string | null;
  readonly onConfirm: (
    turnCount: number,
    messageId: MessageId,
    restoreFiles: boolean,
    scopedRestore?: OrchestrationV2CheckpointScopedRestore,
  ) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const pending = useThreadOverlay(revertConfirmAtom, props.threadKey);
  const checkpoint =
    pending === null ? undefined : findRevertCheckpoint(props.projection, pending.turnCount);
  // Only a missing snapshot depends on the task folder: its repositories may still restore.
  const taskFolderQuery = useEnvironmentQuery(
    checkpoint?.status === "missing" && props.taskFolderPath !== null
      ? filesystemEnvironment.taskFolder({
          environmentId: props.environmentId,
          input: { worktreePath: props.taskFolderPath },
        })
      : null,
  );
  const canPreviewRollback =
    pending !== null &&
    props.threadId !== null &&
    checkpoint !== undefined &&
    !checkpoint.conversationOnly;
  const previewQuery = useEnvironmentQuery(
    canPreviewRollback && props.threadId !== null && checkpoint !== undefined
      ? orchestrationEnvironment.previewCheckpointRollback({
          environmentId: props.environmentId,
          input: {
            threadId: props.threadId,
            scopeId: checkpoint.scopeId,
            checkpointId: checkpoint.id,
          },
        })
      : null,
  );
  const [previewRefreshNonce, setPreviewRefreshNonce] = useState(0);
  const [selectionOverrides, setSelectionOverrides] = useState<{
    readonly key: string;
    readonly data: OrchestrationV2PreviewCheckpointRollbackResult | null;
    readonly overrides: ReadonlyMap<string, boolean>;
  } | null>(null);

  const fileRestore =
    // The server refuses file restore outside an isolated worktree.
    props.projection === null || props.worktreePath === null
      ? null
      : rewindFileRestore({
          projection: props.projection,
          checkpoint,
          taskFolder: taskFolderQuery.data?.taskFolder,
        });

  const previewData = previewQuery.data;
  const selectionContextKey =
    pending === null
      ? "closed"
      : `${props.threadKey}:${pending.instance}:${pending.turnCount}:${pending.messageId}:${checkpoint?.id ?? "none"}:${previewQuery.dataUpdatedAt}:${previewRefreshNonce}`;
  const activeOverrides =
    selectionOverrides !== null &&
    selectionOverrides.key === selectionContextKey &&
    selectionOverrides.data === previewData
      ? selectionOverrides.overrides
      : EMPTY_SELECTION_OVERRIDES;

  let totalFileCount = 0;
  let selectedFileCount = 0;
  let selectedConflictedCount = 0;
  const selectedScopes: Array<OrchestrationV2CheckpointScopedRestoreScope> = [];
  if (previewData !== null && previewData.available) {
    for (const scope of previewData.scopes) {
      if (scope.blockedReason !== undefined) continue;
      const paths: Array<OrchestrationV2CheckpointScopedRestorePath> = [];
      for (const file of scope.files) {
        totalFileCount += 1;
        const checked =
          activeOverrides.get(previewFileKey(scope.scopeId, file.path)) ?? !file.conflicted;
        if (checked) {
          selectedFileCount += 1;
          if (file.conflicted) selectedConflictedCount += 1;
          paths.push({
            path: file.path,
            expectedStateHash: file.stateHash,
          });
        }
      }
      const [firstPath, ...restPaths] = paths;
      if (firstPath !== undefined) {
        selectedScopes.push({
          scopeId: scope.scopeId,
          paths: [firstPath, ...restPaths],
        });
      }
    }
  }
  const [firstScope, ...restScopes] = selectedScopes;
  const scopedRestore: OrchestrationV2CheckpointScopedRestore | undefined =
    firstScope === undefined ? undefined : { scopes: [firstScope, ...restScopes] };

  const canRevertSelectedFiles =
    canPreviewRollback &&
    !previewQuery.isPending &&
    previewQuery.error === null &&
    previewData !== null &&
    previewData.available &&
    scopedRestore !== undefined;

  const toggleFile = (scopeId: CheckpointScopeId, path: string, nextChecked: boolean) => {
    const next = new Map(activeOverrides);
    next.set(previewFileKey(scopeId, path), nextChecked);
    setSelectionOverrides({
      key: selectionContextKey,
      data: previewData,
      overrides: next,
    });
  };

  const setAllFilesSelected = (nextChecked: boolean) => {
    if (previewData === null || !previewData.available) return;
    const next = new Map<string, boolean>();
    for (const scope of previewData.scopes) {
      if (scope.blockedReason !== undefined) continue;
      for (const file of scope.files) {
        next.set(previewFileKey(scope.scopeId, file.path), nextChecked);
      }
    }
    setSelectionOverrides({
      key: selectionContextKey,
      data: previewData,
      overrides: next,
    });
  };

  const refreshPreview = () => {
    setSelectionOverrides(null);
    setPreviewRefreshNonce((nonce) => nonce + 1);
    previewQuery.refresh();
  };

  const confirm = (restoreFiles: boolean) => {
    if (pending === null || (restoreFiles && fileRestore === null)) return;
    setSelectionOverrides(null);
    closeThreadOverlay(revertConfirmAtom);
    props.onConfirm(pending.turnCount, pending.messageId, restoreFiles);
  };

  const confirmSelected = () => {
    if (pending === null || !canRevertSelectedFiles || scopedRestore === undefined) return;
    setSelectionOverrides(null);
    closeThreadOverlay(revertConfirmAtom);
    props.onConfirm(pending.turnCount, pending.messageId, true, scopedRestore);
  };

  const wholeCheckoutDisabledReason =
    fileRestore !== null
      ? null
      : props.worktreePath === null
        ? gt`Whole-checkout revert requires an isolated worktree.`
        : checkpoint?.conversationOnly
          ? m(BLOCKED_REASON_MESSAGES["conversation-only"])
          : checkpoint === undefined
            ? gt`Whole-checkout revert is unavailable because the target checkpoint is missing.`
            : checkpoint.status === "missing" &&
                props.taskFolderPath !== null &&
                taskFolderQuery.isPending
              ? gt`Checking task folder repositories…`
              : gt`Whole-checkout revert is unavailable because this turn’s snapshot is missing or incomplete.`;

  const scopedDisabledReason = canRevertSelectedFiles
    ? null
    : checkpoint?.conversationOnly
      ? m(BLOCKED_REASON_MESSAGES["conversation-only"])
      : props.threadId === null || checkpoint === undefined
        ? gt`Target checkpoint is unavailable for file preview.`
        : previewQuery.error !== null
          ? previewQuery.error
          : previewQuery.isPending
            ? gt`Loading changed files…`
            : previewData === null
              ? gt`File preview is unavailable.`
              : !previewData.available
                ? previewData.blockedReason !== undefined
                  ? m(BLOCKED_REASON_MESSAGES[previewData.blockedReason])
                  : gt`File preview is unavailable for this checkpoint.`
                : totalFileCount === 0
                  ? gt`No files changed since this message.`
                  : gt`Select at least one file to revert.`;

  const scopesToRender =
    previewData === null
      ? []
      : previewData.scopes.filter(
          (scope) =>
            scope.files.length > 0 ||
            scope.blockedReason !== undefined ||
            scope.truncated === true ||
            (scope.skippedUnsupportedPaths?.length ?? 0) > 0,
        );
  const showScopeHeaders = (previewData?.scopes.length ?? 0) > 1;
  const hasTruncatedScope = previewData?.scopes.some((scope) => scope.truncated === true) ?? false;
  const skippedUnsupportedPaths =
    previewData?.scopes.flatMap((scope) => scope.skippedUnsupportedPaths ?? []) ?? [];
  const skippedPreview =
    skippedUnsupportedPaths.length > 3
      ? `${skippedUnsupportedPaths.slice(0, 3).join(", ")}…`
      : skippedUnsupportedPaths.join(", ");
  // Avoid repeating the same reason when the preview panel is already displaying it inline.
  const previewDisplaysScopedState = canPreviewRollback;

  return (
    <AlertDialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open) {
          setSelectionOverrides(null);
          closeThreadOverlay(revertConfirmAtom);
        }
      }}
    >
      <AlertDialogPopup className="max-w-2xl">
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>Edit from here?</T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            {fileRestore === "repositories" ? (
              <T>
                Rewind chat to before this message. Your prompt and attachments return to the
                composer. “Revert repositories too” also undoes your own edits in this thread’s
                repository worktrees. Files in the project folder itself stay as they are.
              </T>
            ) : (
              <T>
                Rewind chat to before this message. Your prompt and attachments return to the
                composer. “Revert files too” also undoes your own edits.
              </T>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="flex min-h-0 flex-col gap-2.5 px-6 pb-4">
          {canPreviewRollback ? (
            <div className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-border/70 bg-muted/30">
              <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-2 text-xs">
                <span className="font-medium text-foreground">
                  {previewData !== null && previewData.available && totalFileCount > 0 ? (
                    <T>
                      Changed files (<Var>{selectedFileCount}</Var>/<Var>{totalFileCount}</Var>{" "}
                      selected)
                    </T>
                  ) : previewQuery.isPending ? (
                    <T>Checking changed files…</T>
                  ) : (
                    <T>Changed files</T>
                  )}
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  {previewData !== null && previewData.available && totalFileCount > 0 ? (
                    <>
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={previewQuery.isPending || selectedFileCount === totalFileCount}
                        onClick={() => setAllFilesSelected(true)}
                      >
                        <T>Select all</T>
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={previewQuery.isPending || selectedFileCount === 0}
                        onClick={() => setAllFilesSelected(false)}
                      >
                        <T>Deselect all</T>
                      </Button>
                    </>
                  ) : null}
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={previewQuery.isPending}
                    onClick={refreshPreview}
                    aria-label={gt`Refresh file preview`}
                  >
                    <RefreshIcon size="xs" refreshing={previewQuery.isPending} />
                    {previewQuery.error !== null ? <T>Retry</T> : <T>Refresh</T>}
                  </Button>
                </div>
              </div>
              {previewQuery.error !== null ? (
                <div className="flex items-center justify-between gap-3 px-3 py-2.5 text-xs text-destructive-foreground">
                  <span>{previewQuery.error}</span>
                  <Button variant="outline" size="xs" onClick={refreshPreview}>
                    <T>Retry</T>
                  </Button>
                </div>
              ) : previewQuery.isPending && previewData === null ? (
                <div className="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground">
                  <Spinner size="sm" />
                  <T>Loading changed files…</T>
                </div>
              ) : previewData !== null && !previewData.available ? (
                <p className="px-3 py-2.5 text-xs text-muted-foreground">
                  {previewData.blockedReason !== undefined ? (
                    m(BLOCKED_REASON_MESSAGES[previewData.blockedReason])
                  ) : (
                    <T>File preview is unavailable for this checkpoint.</T>
                  )}
                </p>
              ) : previewData !== null && totalFileCount === 0 && scopesToRender.length === 0 ? (
                <p className="px-3 py-2.5 text-xs text-muted-foreground">
                  <T>No files changed since this message.</T>
                </p>
              ) : previewData !== null ? (
                <ScrollArea className="max-h-56" scrollFade>
                  <div className="flex flex-col gap-1 p-1.5">
                    {scopesToRender.map((scope) => {
                      const scopeDisabled =
                        !previewData.available || scope.blockedReason !== undefined;
                      return (
                        <div key={scope.scopeId} className="flex flex-col gap-0.5">
                          {showScopeHeaders ? (
                            <div className="flex items-baseline justify-between gap-2 px-2 pt-1.5 pb-0.5 text-2xs font-medium text-muted-foreground">
                              <span className="truncate text-foreground">{scope.name}</span>
                              {scope.relativePath && scope.relativePath !== "." ? (
                                <span className="truncate font-mono text-muted-foreground">
                                  {scope.relativePath}
                                </span>
                              ) : null}
                            </div>
                          ) : null}
                          {scope.blockedReason !== undefined ? (
                            <p className="px-2 py-1 text-xs text-muted-foreground">
                              {m(BLOCKED_REASON_MESSAGES[scope.blockedReason])}
                            </p>
                          ) : null}
                          {scope.files.map((file) => {
                            const checked =
                              activeOverrides.get(previewFileKey(scope.scopeId, file.path)) ??
                              !file.conflicted;
                            return (
                              <label
                                key={file.path}
                                className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-xs hover:bg-accent/50 has-data-disabled:cursor-not-allowed has-data-disabled:opacity-60"
                              >
                                <Checkbox
                                  aria-label={file.path}
                                  checked={checked}
                                  disabled={scopeDisabled || previewQuery.isPending}
                                  onCheckedChange={(nextChecked) =>
                                    toggleFile(scope.scopeId, file.path, nextChecked === true)
                                  }
                                />
                                <span className="min-w-0 flex-1 truncate font-mono text-foreground">
                                  {file.path}
                                </span>
                                <span className="flex shrink-0 items-center gap-1.5">
                                  {file.conflicted ? (
                                    <Badge size="sm" variant="warning">
                                      <T>Modified after turn</T>
                                    </Badge>
                                  ) : null}
                                  {file.action === "restore" ? (
                                    <Badge size="sm" variant="info">
                                      {gt({ context: "checkpoint file revert action" })`Restore`}
                                    </Badge>
                                  ) : file.action === "recreate" ? (
                                    <Badge size="sm" variant="success">
                                      {gt({ context: "checkpoint file revert action" })`Recreate`}
                                    </Badge>
                                  ) : (
                                    <Badge size="sm" variant="error">
                                      {gt({ context: "checkpoint file revert action" })`Delete`}
                                    </Badge>
                                  )}
                                </span>
                              </label>
                            );
                          })}
                        </div>
                      );
                    })}
                    {totalFileCount === 0 ? (
                      <p className="px-2 py-1.5 text-xs text-muted-foreground">
                        <T>No files changed since this message.</T>
                      </p>
                    ) : null}
                  </div>
                </ScrollArea>
              ) : null}
              {hasTruncatedScope || skippedUnsupportedPaths.length > 0 ? (
                <div className="flex flex-col gap-0.5 border-t border-border/60 px-3 py-2 text-2xs text-muted-foreground">
                  {hasTruncatedScope ? (
                    <p>
                      <T>
                        Some changed files were omitted because the diff exceeded the preview limit.
                      </T>
                    </p>
                  ) : null}
                  {skippedUnsupportedPaths.length > 0 ? (
                    <p>
                      {gt`Skipped ${plural(
                        { count: skippedUnsupportedPaths.length },
                        {
                          one: part`${{ count: skippedUnsupportedPaths.length }} unsupported path (${{ paths: skippedPreview }})`,
                          other: part`${{ count: skippedUnsupportedPaths.length }} unsupported paths (${{ paths: skippedPreview }})`,
                        },
                      )}.`}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
          {selectedConflictedCount > 0 ? (
            <p className="text-xs text-warning-foreground">
              <T>Selected files modified after this turn will overwrite newer edits on disk.</T>
            </p>
          ) : null}
          {wholeCheckoutDisabledReason !== null ||
          (scopedDisabledReason !== null && (!previewDisplaysScopedState || totalFileCount > 0)) ? (
            <div className="flex flex-col gap-1 text-xs text-muted-foreground">
              {wholeCheckoutDisabledReason !== null ? (
                <p>
                  <T>
                    Revert files too: <Var>{wholeCheckoutDisabledReason}</Var>
                  </T>
                </p>
              ) : null}
              {scopedDisabledReason !== null &&
              (!previewDisplaysScopedState || totalFileCount > 0) ? (
                <p>
                  <T>
                    Revert selected files: <Var>{scopedDisabledReason}</Var>
                  </T>
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            variant="destructive-outline"
            disabled={fileRestore === null}
            onClick={() => confirm(true)}
          >
            {fileRestore === "repositories" ? (
              <T>Revert repositories too</T>
            ) : (
              <T>Revert files too</T>
            )}
          </Button>
          <Button
            variant="destructive-outline"
            disabled={!canRevertSelectedFiles}
            onClick={confirmSelected}
          >
            <T>Revert selected files</T>
          </Button>
          <Button onClick={() => confirm(false)}>
            <T>Revert and keep changes</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
