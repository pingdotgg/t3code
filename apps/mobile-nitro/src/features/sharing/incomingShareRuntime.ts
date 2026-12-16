import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import {
  activeNavigationRouteAtom,
  openNewChatWithDraft,
} from "../../navigation/rootNavigation.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import { addSharedAttachmentFiles } from "../../state/composerAttachments.ts";
import {
  onComposerDraftsReady,
  readComposerDraft,
  waitForComposerDraftsLoaded,
} from "../../state/composerDrafts.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { beginNewChat, newChatDraftAtom } from "../../state/newChat.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentProjects } from "../../state/threads.ts";
import { chooseOption, showAlert } from "../../ui/uikit.ts";
import { queueComposerDraft } from "../thread/Composer.tsx";
import { globalVoiceSession } from "../voice/voiceSession.ts";
import {
  mergeSharedText,
  parseIncomingSharePayloads,
  type ParsedIncomingShare,
} from "./incomingShareModel.ts";

const INITIAL_SHARE_CHECK_DELAY_MS = 350;

let installed = false;
let running = false;
const pendingShares: ParsedIncomingShare[] = [];
let pendingClearFingerprint: string | null = null;
let waitingForTarget = false;

function resolveNewChatEnvironmentId(): EnvironmentId | null {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft?.environmentId) return draft.environmentId;
  const firstProject = appAtomRegistry.get(environmentProjects.projectsAtom)[0];
  if (firstProject) return firstProject.environmentId;
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  const firstEntry = catalog.entries.values().next().value;
  return firstEntry?.target.environmentId ?? null;
}

async function applyShareToTarget(
  share: ParsedIncomingShare,
  target: ScopedThreadRef,
): Promise<void> {
  const key = `${target.environmentId}:${target.threadId}`;
  // The user did not include this share when they pressed Send. Keep it with the transcript for review.
  globalVoiceSession.cancelPendingSend(key);
  if (share.text) {
    try {
      await waitForComposerDraftsLoaded();
    } catch {
      // Retry once, then keep the chosen destination until a later draft read succeeds.
      await new Promise<void>(onComposerDraftsReady);
    }
  }
  const { warnings } = await addSharedAttachmentFiles({
    key,
    environmentId: target.environmentId,
    fileURLs: share.fileURLs,
  });
  if (share.text) {
    // An import can fail and retry, or a new dictation can queue Send while we wait.
    globalVoiceSession.cancelPendingSend(key);
    const merged = mergeSharedText(readComposerDraft(key).text, share.text);
    queueComposerDraft(target, merged, "append");
  }
  if (warnings.length > 0) {
    void showAlert(m(msg("Some shared content was skipped")), warnings.join("\n"));
  }
}

async function cleanupShareFiles(uris: ReadonlyArray<string>): Promise<void> {
  const platform = t3Platform();
  await Promise.all(uris.map((uri) => platform.removeFileAtUri(uri).catch(() => undefined)));
}

async function presentShare(share: ParsedIncomingShare): Promise<boolean> {
  const activeRoute = appAtomRegistry.get(activeNavigationRouteAtom);
  // If an existing thread is currently open on screen, let the user pick current thread vs new chat.
  if (activeRoute.name === "Thread" && activeRoute.threadRef !== null) {
    const choice = await chooseOption(m(msg("Add shared content")), [
      { title: m(msg("Current thread")), selected: false },
      { title: m(msg("New chat")), selected: false },
    ]);
    if (choice === 0) {
      await applyShareToTarget(share, activeRoute.threadRef);
      return true;
    }
    if (choice < 0) return false;
  }

  let draft = appAtomRegistry.get(newChatDraftAtom);
  if (activeRoute.name !== "NewChat" || draft === null) {
    beginNewChat();
    draft = appAtomRegistry.get(newChatDraftAtom);
  }
  const environmentId = resolveNewChatEnvironmentId();
  if (draft === null || environmentId === null) {
    openNewChatWithDraft();
    return false;
  }

  openNewChatWithDraft();
  await applyShareToTarget(share, { environmentId, threadId: draft.threadId });
  return true;
}

// Both platforms keep one batch. Snapshot each arrival even while the picker or an import is open.
function captureIncomingShare(): void {
  const platform = t3Platform();
  const payloads = platform.getIncomingSharePayloads();
  const parsed = parseIncomingSharePayloads(payloads);
  if (parsed === null || parsed.fingerprint === pendingClearFingerprint) {
    if (payloads.length > 0) platform.clearIncomingSharePayloads();
  } else if (pendingShares.at(-1)?.fingerprint !== parsed.fingerprint) {
    pendingShares.push(parsed);
  }
  pendingClearFingerprint = null;
}

async function ingestShares(): Promise<void> {
  captureIncomingShare();
  if (running) {
    // Foregrounding or receiving another share can retry a stalled read.
    if (pendingShares[0]?.text) void waitForComposerDraftsLoaded();
    return;
  }
  running = true;
  try {
    while (true) {
      const share = pendingShares[0];
      if (!share) return;
      const applied = await presentShare(share);
      waitingForTarget = !applied && resolveNewChatEnvironmentId() === null;
      if (waitingForTarget) return;

      await cleanupShareFiles(share.allFileURIs);
      pendingShares.shift();
      if (pendingShares.length === 0) {
        // Clear only the batch we handled. A failed clear must not import it twice.
        pendingClearFingerprint = share.fingerprint;
        captureIncomingShare();
      }
    }
  } finally {
    running = false;
  }
}

function triggerIngest(): void {
  void ingestShares().catch(() => undefined);
}

/**
 * Installs app-lifetime incoming share ingestion for iOS Share Extension and Android Share Intent.
 * Defers initial check past cold launch so startup stays under 500ms.
 */
export function installIncomingShareRuntime(): () => void {
  if (installed) return () => {};
  installed = true;

  const platform = t3Platform();
  try {
    platform.setIncomingShareListener(() => triggerIngest());
  } catch {}

  const stopAppState = onAppStateChange((state) => {
    if (state === "active") triggerIngest();
  });

  // If a share arrived before any environment loaded, deliver it once the catalog settles.
  const stopCatalog = appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, (catalog) => {
    if (catalog.isReady && waitingForTarget && catalog.entries.size > 0) {
      triggerIngest();
    }
  });

  const initialTimer = setTimeout(() => triggerIngest(), INITIAL_SHARE_CHECK_DELAY_MS);

  return () => {
    clearTimeout(initialTimer);
    stopAppState();
    stopCatalog();
    try {
      platform.setIncomingShareListener(undefined);
    } catch {}
    installed = false;
  };
}
