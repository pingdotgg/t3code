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
import { beginNewChat, newChatDraftAtom, newChatSent, updateNewChat } from "../../state/newChat.ts";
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
type ShareResult = "done" | "waitingForTarget" | "reselect";

let installed = false;
let running = false;
const pendingShares: ParsedIncomingShare[] = [];
let pendingClearFingerprint: string | null = null;
let shareResult: ShareResult = "done";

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
  isTargetCurrent = () => true,
): Promise<"done" | "reselect"> {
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
  if (!isTargetCurrent()) return "reselect";
  const { warnings } = await addSharedAttachmentFiles({
    key,
    environmentId: target.environmentId,
    fileURLs: share.fileURLs,
    isTargetCurrent,
  });
  if (!isTargetCurrent()) return "reselect";
  if (share.text) {
    // An import can fail and retry, or a new dictation can queue Send while we wait.
    globalVoiceSession.cancelPendingSend(key);
    const merged = mergeSharedText(readComposerDraft(key).text, share.text);
    queueComposerDraft(target, merged, "append");
  }
  if (warnings.length > 0) {
    void showAlert(m(msg("Some shared content was skipped")), warnings.join("\n"));
  }
  return "done";
}

async function cleanupShareFiles(uris: ReadonlyArray<string>): Promise<void> {
  const platform = t3Platform();
  await Promise.all(uris.map((uri) => platform.removeFileAtUri(uri).catch(() => undefined)));
}

async function presentShare(share: ParsedIncomingShare, reselect: boolean): Promise<ShareResult> {
  const activeRoute = appAtomRegistry.get(activeNavigationRouteAtom);
  const thread = activeRoute.name === "Thread" ? activeRoute.threadRef : null;
  const sending = activeRoute.name === "NewChat" ? appAtomRegistry.get(newChatDraftAtom) : null;
  if (thread !== null || reselect) {
    const options = [{ title: m(msg("New chat")), selected: false }];
    if (thread !== null) options.unshift({ title: m(msg("Current thread")), selected: false });
    const choice = await chooseOption(m(msg("Add shared content")), options);
    if (choice < 0) return "done";
    if (choice === 0 && thread !== null) return applyShareToTarget(share, thread);
    if (activeRoute.name === "NewChat" && appAtomRegistry.get(newChatDraftAtom) !== sending) {
      return "reselect";
    }
  }

  // A share that arrives mid-send goes to the next draft, not the thread being sent.
  if (sending !== null) await newChatSent(sending.threadId);
  let draft = appAtomRegistry.get(newChatDraftAtom);
  if (appAtomRegistry.get(activeNavigationRouteAtom).name !== "NewChat" || draft === null) {
    beginNewChat();
    // Keep the environment the sent draft was on, which the share would have used before.
    if (sending?.environmentId && appAtomRegistry.get(newChatDraftAtom)?.environmentId === null) {
      updateNewChat({ environmentId: sending.environmentId });
    }
    draft = appAtomRegistry.get(newChatDraftAtom);
  }
  const environmentId = resolveNewChatEnvironmentId();
  openNewChatWithDraft();
  if (draft === null || environmentId === null) {
    return "waitingForTarget";
  }

  // Compose can replace the one unsent draft while a read or a file import is pending.
  const { threadId } = draft;
  return applyShareToTarget(
    share,
    { environmentId, threadId },
    () =>
      appAtomRegistry.get(newChatDraftAtom)?.threadId === threadId &&
      resolveNewChatEnvironmentId() === environmentId,
  );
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
      shareResult = await presentShare(share, shareResult === "reselect");
      if (shareResult === "reselect") continue;
      if (shareResult === "waitingForTarget") return;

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
    if (catalog.isReady && shareResult === "waitingForTarget" && catalog.entries.size > 0) {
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
