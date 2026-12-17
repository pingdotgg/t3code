import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import {
  activeNavigationRouteAtom,
  openNewChatWithDraft,
} from "../../navigation/rootNavigation.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import { addSharedAttachmentFiles } from "../../state/composerAttachments.ts";
import { readComposerDraft, waitForComposerDraftsLoaded } from "../../state/composerDrafts.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { beginNewChat, newChatDraftAtom, newChatSent, updateNewChat } from "../../state/newChat.ts";
import { newChatTargetsAtom } from "../../state/newChatTargets.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { chooseOption, showAlert } from "../../ui/uikit.ts";
import { queueComposerDraft } from "../thread/Composer.tsx";
import { globalVoiceSession } from "../voice/voiceSession.ts";
import {
  incomingShareFingerprint,
  mergeSharedText,
  parseIncomingSharePayloads,
  type ParsedIncomingShare,
} from "./incomingShareModel.ts";

const INITIAL_SHARE_CHECK_DELAY_MS = 350;

let installed = false;
let running = false;
let pendingRerun = false;
let pendingClearFingerprint: string | null = null;
let waitingForTarget = false;

async function applyShareToTarget(
  share: ParsedIncomingShare,
  target: ScopedThreadRef,
): Promise<void> {
  await waitForComposerDraftsLoaded().catch(() => undefined);
  const key = `${target.environmentId}:${target.threadId}`;
  // The user did not include this share when they pressed Send. Keep it with the transcript for review.
  globalVoiceSession.cancelPendingSend(key);
  if (share.text) {
    const merged = mergeSharedText(readComposerDraft(key).text, share.text);
    queueComposerDraft(target, merged, "append");
  }
  const { warnings } = await addSharedAttachmentFiles({
    key,
    environmentId: target.environmentId,
    fileURLs: share.fileURLs,
  });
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
    if (choice < 0) return true;
  }

  const sending = activeRoute.name === "NewChat" ? appAtomRegistry.get(newChatDraftAtom) : null;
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
  const target = appAtomRegistry.get(newChatTargetsAtom).resolve(draft?.environmentId ?? null);
  if (draft === null || target === null) {
    waitingForTarget = true;
    openNewChatWithDraft();
    return false;
  }

  // Drafts are keyed by machine. A reconnect during import must not move New Chat to another key.
  const { environmentId } = target;
  if (draft.environmentId !== environmentId) updateNewChat({ environmentId });
  openNewChatWithDraft();
  await applyShareToTarget(share, { environmentId, threadId: draft.threadId });
  return true;
}

async function ingestOnce(): Promise<void> {
  const platform = t3Platform();
  let payloads;
  try {
    payloads = platform.getIncomingSharePayloads();
  } catch {
    return;
  }
  if (payloads.length === 0) {
    waitingForTarget = false;
    pendingClearFingerprint = null;
    return;
  }

  const parsed = parseIncomingSharePayloads(payloads);
  if (parsed !== null && parsed.fingerprint !== pendingClearFingerprint) {
    const handled = await presentShare(parsed);
    if (!handled) return;
    pendingClearFingerprint = parsed.fingerprint;
  }

  // Retry a failed clear without importing twice. A later share can have identical content.
  waitingForTarget = false;
  if (parsed !== null) await cleanupShareFiles(parsed.allFileURIs);
  try {
    // Both platforms keep one batch. A new share can replace it while we wait for the picker or files.
    if (
      parsed !== null &&
      incomingShareFingerprint(platform.getIncomingSharePayloads()) !== parsed.fingerprint
    ) {
      pendingRerun = true;
    } else {
      platform.clearIncomingSharePayloads();
    }
    pendingClearFingerprint = null;
  } catch {}
}

function triggerIngest(): void {
  if (running) {
    pendingRerun = true;
    return;
  }
  running = true;
  void (async () => {
    do {
      pendingRerun = false;
      await ingestOnce().catch(() => undefined);
    } while (pendingRerun);
    running = false;
  })();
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
    if (
      waitingForTarget &&
      catalog.isReady &&
      appAtomRegistry.get(newChatTargetsAtom).targets.length > 0
    ) {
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
