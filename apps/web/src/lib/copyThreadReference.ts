import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatFilePathForClipboard } from "@t3tools/client-runtime/media-actions";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  resolveThreadReferenceCopyTarget,
  threadChipCopyTarget,
  type ThreadReferenceCopyTarget,
} from "@t3tools/client-runtime/thread-reference";
import type {
  ComposerContextClipboardFragment,
  EnvironmentId,
  ScopedThreadRef,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextClipboardHtml,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { msg, select } from "gt-react";

import { changeRequestTermKind } from "../components/pullRequest/changeRequestTerm";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import type { DiffPanelSelection } from "../diffPanelStore";
import { type ClipboardTarget, writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { m, type MessageResolver } from "../i18n/messages";
import { linkedThreadTitle } from "../linkedThreadSurface";
import type { RightPanelSurface } from "../rightPanelStore";

const COPY_FEEDBACK_TOAST_TIMEOUT_MS = 2_500;
let activeCopyFeedbackToastId: ReturnType<typeof toastManager.add> | null = null;

export interface CopyReferenceOptions {
  /** Show a brief confirmation toast naming what was copied (used for keyboard shortcuts and command palette). */
  readonly notifySuccess?: boolean;
}

export type ActiveReferenceCopyKind =
  | "browser-url"
  | "pull-request"
  | "issue"
  | "file"
  | "folder"
  | "commit"
  | "thread";

export interface ActiveReferenceCopyTarget {
  readonly kind: ActiveReferenceCopyKind;
  readonly value: string;
  readonly description: string;
  readonly fragment?: ComposerContextClipboardFragment;
  readonly clipboardTarget: ClipboardTarget;
  readonly paletteTitle: string;
  readonly paletteSearchTerms: ReadonlyArray<string>;
  readonly successTitle: string;
  readonly failureTitle: string;
}

export interface ResolveActiveReferenceCopyTargetInput {
  readonly activeSurface: RightPanelSurface | null;
  readonly browserUrl?: string | null | undefined;
  readonly pullRequestUrl?: string | null | undefined;
  readonly issueUrl?: string | null | undefined;
  readonly workspaceRoot?: string | null | undefined;
  readonly diffSelection?: DiffPanelSelection | null | undefined;
  readonly sideThreadTitle?: string | null | undefined;
  readonly panelEnvironmentId?: EnvironmentId | null | undefined;
  readonly thread: {
    readonly threadRef: ScopedThreadRef;
    readonly title: string;
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
    readonly linkedPullRequestUrl?: string | null | undefined;
  } | null;
  readonly hostedAppUrl?: string | undefined;
}

function pullRequestCopyTarget(url: string, resolve: MessageResolver): ActiveReferenceCopyTarget {
  const terminology = (
    sourceControlClients.findByChangeRequestUrl(url) ?? sourceControlClients.get(undefined)
  ).changeRequest;
  const term = changeRequestTermKind(terminology);
  return {
    kind: "pull-request",
    value: url,
    description: url,
    clipboardTarget: {
      target: `${terminology.singular} link`,
      unavailableMessage: msg`Clipboard API is unavailable while copying ${select(
        { term },
        {
          mr: "merge request",
          cr: "change request",
          other: "pull request",
        },
      )} link.`,
      failureMessage: msg`Failed to copy ${select(
        { term },
        {
          mr: "merge request",
          cr: "change request",
          other: "pull request",
        },
      )} link to the clipboard.`,
    },
    paletteTitle: resolve(
      msg`Copy ${select(
        { term },
        {
          mr: "MR",
          cr: "change request",
          other: "PR",
        },
      )} link`,
    ),
    paletteSearchTerms: ["copy", "pull request", "pr", "mr", "link", "url", "reference"],
    successTitle: resolve(
      msg`${select(
        { term },
        {
          mr: "MR",
          cr: "Change request",
          other: "PR",
        },
      )} link copied`,
    ),
    failureTitle: resolve(
      msg`Failed to copy ${select(
        { term },
        {
          mr: "MR",
          cr: "change request",
          other: "PR",
        },
      )} link`,
    ),
  };
}

function threadCopyTarget(
  target: ThreadReferenceCopyTarget,
  resolve: MessageResolver,
): ActiveReferenceCopyTarget {
  return {
    kind: "thread",
    value: target.value,
    description: target.description,
    ...(target.fragment === undefined ? {} : { fragment: target.fragment }),
    clipboardTarget: {
      target: target.clipboardTarget,
      unavailableMessage: msg("Clipboard API is unavailable while copying thread."),
      failureMessage: msg("Failed to copy thread to the clipboard."),
    },
    paletteTitle: resolve(msg("Copy thread")),
    paletteSearchTerms: ["copy", "thread", "thread id", "link", "reference"],
    successTitle: target.successTitle,
    failureTitle: target.failureTitle,
  };
}

function filePathCopyTarget(
  relativePath: string,
  workspaceRoot: string | null | undefined,
  resolve: MessageResolver,
): ActiveReferenceCopyTarget {
  const value = formatFilePathForClipboard(
    relativePath,
    resolvePathLinkTarget(relativePath, workspaceRoot ?? ""),
  );
  return {
    kind: "file",
    value,
    description: value,
    clipboardTarget: {
      target: "file path",
      unavailableMessage: msg("Clipboard API is unavailable while copying file path."),
      failureMessage: msg("Failed to copy file path to the clipboard."),
    },
    paletteTitle: resolve(msg("Copy file path")),
    paletteSearchTerms: ["copy", "file", "path", "link", "reference"],
    successTitle: resolve(msg("File path copied")),
    failureTitle: resolve(msg("Failed to copy file path")),
  };
}

/**
 * Resolves what `thread.copyReference` (Cmd/Ctrl+Shift+C) should copy.
 * An open right-panel surface with its own URL, path, commit, or thread takes priority;
 * otherwise this falls back to the active thread's linked PR or thread link.
 */
export function resolveActiveReferenceCopyTarget(
  input: ResolveActiveReferenceCopyTargetInput,
  resolve: MessageResolver = m,
): ActiveReferenceCopyTarget | null {
  const { activeSurface } = input;
  if (activeSurface !== null) {
    switch (activeSurface.kind) {
      case "preview": {
        const url = input.browserUrl?.trim() ?? "";
        if (url.length > 0) {
          return {
            kind: "browser-url",
            value: url,
            description: url,
            clipboardTarget: {
              target: "browser URL",
              unavailableMessage: msg("Clipboard API is unavailable while copying browser URL."),
              failureMessage: msg("Failed to copy browser URL to the clipboard."),
            },
            paletteTitle: resolve(msg("Copy browser URL")),
            paletteSearchTerms: ["copy", "browser", "preview", "url", "link", "reference"],
            successTitle: resolve(msg("Browser URL copied")),
            failureTitle: resolve(msg("Failed to copy browser URL")),
          };
        }
        break;
      }
      case "pull-request": {
        const url = input.pullRequestUrl?.trim() ?? "";
        // Wait while an open PR pane is still loading rather than copying another PR or the thread.
        return url.length > 0 ? pullRequestCopyTarget(url, resolve) : null;
      }
      case "issue": {
        const url = input.issueUrl?.trim() ?? "";
        // Wait while an open issue pane is still loading rather than copying the thread.
        if (url.length === 0) return null;
        return {
          kind: "issue",
          value: url,
          description: url,
          clipboardTarget: {
            target: "issue link",
            unavailableMessage: msg("Clipboard API is unavailable while copying issue link."),
            failureMessage: msg("Failed to copy issue link to the clipboard."),
          },
          paletteTitle: resolve(msg("Copy issue link")),
          paletteSearchTerms: ["copy", "issue", "link", "url", "reference"],
          successTitle: resolve(msg("Issue link copied")),
          failureTitle: resolve(msg("Failed to copy issue link")),
        };
      }
      case "file": {
        if (
          activeSurface.attachment === undefined &&
          activeSurface.relativePath.trim().length > 0
        ) {
          return filePathCopyTarget(activeSurface.relativePath, input.workspaceRoot, resolve);
        }
        break;
      }
      case "files": {
        const workspaceRoot = input.workspaceRoot?.trim() ?? "";
        if (workspaceRoot.length > 0) {
          const value = formatFilePathForClipboard(workspaceRoot);
          return {
            kind: "folder",
            value,
            description: value,
            clipboardTarget: {
              target: "folder path",
              unavailableMessage: msg("Clipboard API is unavailable while copying folder path."),
              failureMessage: msg("Failed to copy folder path to the clipboard."),
            },
            paletteTitle: resolve(msg("Copy folder path")),
            paletteSearchTerms: ["copy", "folder", "directory", "path", "files", "reference"],
            successTitle: resolve(msg("Folder path copied")),
            failureTitle: resolve(msg("Failed to copy folder path")),
          };
        }
        break;
      }
      case "diff": {
        const selection = input.diffSelection;
        if (
          selection?.kind === "turn" &&
          selection.filePath &&
          selection.filePath.trim().length > 0
        ) {
          return filePathCopyTarget(selection.filePath, input.workspaceRoot, resolve);
        }
        if (selection?.kind === "commit" && selection.sha.trim().length > 0) {
          return {
            kind: "commit",
            value: selection.sha,
            description: selection.sha,
            clipboardTarget: {
              target: "commit SHA",
              unavailableMessage: msg("Clipboard API is unavailable while copying commit SHA."),
              failureMessage: msg("Failed to copy commit SHA to the clipboard."),
            },
            paletteTitle: resolve(msg("Copy commit SHA")),
            paletteSearchTerms: ["copy", "commit", "sha", "hash", "diff", "reference"],
            successTitle: resolve(msg("Commit SHA copied")),
            failureTitle: resolve(msg("Failed to copy commit SHA")),
          };
        }
        break;
      }
      case "thread": {
        if (input.panelEnvironmentId) {
          const ref = scopeThreadRef(input.panelEnvironmentId, activeSurface.threadId);
          return threadCopyTarget(
            threadChipCopyTarget(ref, input.sideThreadTitle ?? "", input.hostedAppUrl, resolve),
            resolve,
          );
        }
        break;
      }
      case "linked-thread": {
        const ref = scopeThreadRef(activeSurface.environmentId, activeSurface.threadId);
        const title = linkedThreadTitle(activeSurface, activeSurface.label);
        return threadCopyTarget(
          threadChipCopyTarget(ref, title, input.hostedAppUrl, resolve),
          resolve,
        );
      }
      case "pull-requests":
      case "subagents":
      case "device":
      case "terminal":
      case "workflow-run":
        break;
    }
  }

  if (input.thread === null) return null;
  const fallback = resolveThreadReferenceCopyTarget(
    {
      threadRef: input.thread.threadRef,
      title: input.thread.title,
      ...(input.thread.pullRequests === undefined
        ? {}
        : { pullRequests: input.thread.pullRequests }),
      ...(input.thread.linkedPullRequestUrl === undefined
        ? {}
        : { linkedPullRequestUrl: input.thread.linkedPullRequestUrl }),
      ...(input.hostedAppUrl === undefined ? {} : { hostedAppUrl: input.hostedAppUrl }),
    },
    resolve,
  );
  if (fallback === null) return null;
  return fallback.kind === "pull-request"
    ? pullRequestCopyTarget(fallback.value, resolve)
    : threadCopyTarget(fallback, resolve);
}

function showCopySuccessToast(title: string, description: string): void {
  if (activeCopyFeedbackToastId !== null) {
    toastManager.close(activeCopyFeedbackToastId);
  }
  activeCopyFeedbackToastId = toastManager.add(
    stackedThreadToast({
      type: "success",
      title,
      description,
      timeout: COPY_FEEDBACK_TOAST_TIMEOUT_MS,
    }),
  );
}

export async function copyActiveReference(
  target: ActiveReferenceCopyTarget,
  options?: CopyReferenceOptions,
): Promise<void> {
  const fragment = target.fragment ? encodeComposerContextFragment(target.fragment) : null;
  try {
    const didCopy = await writeTextToClipboard(
      target.value,
      target.clipboardTarget,
      fragment ? { [COMPOSER_CONTEXT_CLIPBOARD_MIME]: fragment } : undefined,
    );
    if (didCopy && options?.notifySuccess) {
      showCopySuccessToast(target.successTitle, target.description);
    }
  } catch (error) {
    console.error(error);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: target.failureTitle,
        description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
      }),
    );
  }
}

/** Writes a thread reference synchronously into a native `copy` event's clipboard payload. */
export function writeThreadReferenceToClipboardEvent(
  event: ClipboardEvent,
  target: ThreadReferenceCopyTarget,
  options?: CopyReferenceOptions,
): boolean {
  if (!event.clipboardData) return false;
  event.clipboardData.setData("text/plain", target.value);
  const fragment = target.fragment ? encodeComposerContextFragment(target.fragment) : null;
  if (fragment) {
    event.clipboardData.setData(COMPOSER_CONTEXT_CLIPBOARD_MIME, fragment);
    event.clipboardData.setData(
      "text/html",
      encodeComposerContextClipboardHtml(target.value, fragment),
    );
  }
  event.preventDefault();
  if (options?.notifySuccess) {
    showCopySuccessToast(target.successTitle, target.description);
  }
  return true;
}

export async function copyThreadReference(
  target: ThreadReferenceCopyTarget,
  options?: CopyReferenceOptions,
): Promise<void> {
  const fragment = target.fragment ? encodeComposerContextFragment(target.fragment) : null;
  try {
    const didCopy = await writeTextToClipboard(
      target.value,
      target.kind === "pull-request"
        ? {
            target: target.clipboardTarget,
            unavailableMessage: msg(
              "Clipboard API is unavailable while copying pull request link.",
            ),
            failureMessage: msg("Failed to copy pull request link to the clipboard."),
          }
        : target.clipboardTarget === "threads"
          ? {
              target: target.clipboardTarget,
              unavailableMessage: msg("Clipboard API is unavailable while copying threads."),
              failureMessage: msg("Failed to copy threads to the clipboard."),
            }
          : {
              target: target.clipboardTarget,
              unavailableMessage: msg("Clipboard API is unavailable while copying thread."),
              failureMessage: msg("Failed to copy thread to the clipboard."),
            },
      fragment ? { [COMPOSER_CONTEXT_CLIPBOARD_MIME]: fragment } : undefined,
    );
    if (didCopy && options?.notifySuccess) {
      showCopySuccessToast(target.successTitle, target.description);
    }
  } catch (error) {
    console.error(error);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: target.failureTitle,
        description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
      }),
    );
  }
}
