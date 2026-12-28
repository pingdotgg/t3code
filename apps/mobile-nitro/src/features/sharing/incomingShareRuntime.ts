import {
  resolveIncomingShareRouting,
  type IncomingShareTarget,
} from "@t3tools/client-runtime/incoming-share-target";
import { fileAttachmentTooLargeMessage } from "@t3tools/client-runtime/state/attachments";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import {
  activeNavigationRouteAtom,
  openAppLink,
  openNewChatWithDraft,
} from "../../navigation/rootNavigation.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import { addSharedAttachmentFiles } from "../../state/composerAttachments.ts";
import { readComposerDraft, waitForComposerDraftsLoaded } from "../../state/composerDrafts.ts";
import { environmentCatalog, environmentShell } from "../../state/environments.ts";
import {
  beginNewChat,
  newChatDraftAtom,
  newChatSent,
  selectNewChatProject,
  updateNewChat,
} from "../../state/newChat.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { chooseOption, showAlert } from "../../ui/uikit.ts";
import { queueComposerDraft } from "../thread/Composer.tsx";
import { globalVoiceSession } from "../voice/voiceSession.ts";
import {
  incomingShareFingerprint,
  mergeSharedText,
  parseIncomingSharePayloads,
  type ParsedIncomingShare,
} from "./incomingShareModel.ts";
import { donateProjectShareTarget, donateThreadShareTarget } from "./shareTargetsRuntime.ts";

const INITIAL_SHARE_CHECK_DELAY_MS = 350;
const TARGET_RESOLVE_TIMEOUT_MS = 2_500;

let installed = false;
let running = false;
let pendingRerun = false;
let pendingClearFingerprint: string | null = null;
let waitingForTarget: ParsedIncomingShare | null = null;
let waitingTargetSinceMs: number | null = null;
let waitingTargetTimer: ReturnType<typeof setTimeout> | null = null;

function resolveNewChatEnvironmentId(): EnvironmentId | null {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft?.environmentId) return draft.environmentId;
  const firstProject = appAtomRegistry.get(environmentProjects.projectsAtom)[0];
  if (firstProject) return firstProject.environmentId;
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  const firstEntry = catalog.entries.values().next().value;
  return firstEntry?.target.environmentId ?? null;
}

function targetEnvironmentLoaded(target: IncomingShareTarget): boolean {
  const shell = appAtomRegistry.get(environmentShell.stateValueAtom(target.environmentId));
  return Option.isSome(shell.snapshot) || shell.status === "live";
}

function evaluateShareRouting(share: ParsedIncomingShare, timedOut: boolean) {
  const activeRoute = appAtomRegistry.get(activeNavigationRouteAtom);
  const activeThreadRef =
    activeRoute.name === "Thread" && activeRoute.threadRef !== null ? activeRoute.threadRef : null;
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  const { target } = share;

  const hasTargetEnvironment = target !== null && catalog.entries.has(target.environmentId);
  const hasThread =
    target?.kind === "thread" &&
    appAtomRegistry.get(
      environmentThreadShells.threadShellAtom({
        environmentId: target.environmentId,
        threadId: target.threadId,
      }),
    ) !== null;
  const hasProject =
    target?.kind === "project" &&
    appAtomRegistry.get(
      environmentProjects.projectAtom({
        environmentId: target.environmentId,
        projectId: target.projectId,
      }),
    ) !== null;

  return resolveIncomingShareRouting({
    target,
    activeThreadRef,
    catalogReady: timedOut || catalog.isReady,
    hasTargetEnvironment,
    targetEnvironmentLoaded:
      timedOut || (target !== null && hasTargetEnvironment && targetEnvironmentLoaded(target)),
    hasThread,
    hasProject,
  });
}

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
  const imported = await addSharedAttachmentFiles({
    key,
    environmentId: target.environmentId,
    fileURLs: share.fileURLs,
  });
  const warnings = [
    ...share.oversizedNames.map((name) =>
      fileAttachmentTooLargeMessage(name, PROVIDER_SEND_TURN_MAX_FILE_BYTES, m),
    ),
    ...imported.warnings,
  ];
  if (warnings.length > 0) {
    void showAlert(m(msg("Some shared content was skipped")), warnings.join("\n"));
  }
}

async function cleanupShareFiles(uris: ReadonlyArray<string>): Promise<void> {
  const platform = t3Platform();
  await Promise.all(uris.map((uri) => platform.removeFileAtUri(uri).catch(() => undefined)));
}

function clearTargetWaitTimer(): void {
  if (waitingTargetTimer !== null) {
    clearTimeout(waitingTargetTimer);
    waitingTargetTimer = null;
  }
  waitingTargetSinceMs = null;
}

async function openUntargetedNewChat(share: ParsedIncomingShare): Promise<boolean> {
  const activeRoute = appAtomRegistry.get(activeNavigationRouteAtom);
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
  const environmentId = resolveNewChatEnvironmentId();
  if (draft === null || environmentId === null) {
    openNewChatWithDraft();
    return false;
  }

  openNewChatWithDraft();
  await applyShareToTarget(share, { environmentId, threadId: draft.threadId });
  return true;
}

type PresentShareOutcome = "applied" | "cancelled" | "wait";

async function presentShare(share: ParsedIncomingShare): Promise<PresentShareOutcome> {
  const timedOut =
    waitingTargetSinceMs !== null && Date.now() - waitingTargetSinceMs >= TARGET_RESOLVE_TIMEOUT_MS;
  const decision = evaluateShareRouting(share, timedOut);

  switch (decision.kind) {
    case "wait-for-catalog":
      return "wait";

    case "thread": {
      const targetRef: ScopedThreadRef = {
        environmentId: decision.environmentId,
        threadId: decision.threadId,
      };
      openAppLink({
        kind: "thread",
        environmentId: decision.environmentId,
        threadId: decision.threadId,
      });
      await applyShareToTarget(share, targetRef);
      donateThreadShareTarget(targetRef);
      return "applied";
    }

    case "project-new-chat": {
      const sending =
        appAtomRegistry.get(activeNavigationRouteAtom).name === "NewChat"
          ? appAtomRegistry.get(newChatDraftAtom)
          : null;
      if (sending !== null) await newChatSent(sending.threadId);
      beginNewChat();
      selectNewChatProject(decision.environmentId, decision.projectId);
      const draft = appAtomRegistry.get(newChatDraftAtom);
      if (draft === null) return "wait";
      openNewChatWithDraft();
      await applyShareToTarget(share, {
        environmentId: decision.environmentId,
        threadId: draft.threadId,
      });
      donateProjectShareTarget({
        environmentId: decision.environmentId,
        projectId: decision.projectId,
      });
      return "applied";
    }

    case "prompt-active-thread-or-new-chat": {
      const choice = await chooseOption(m(msg("Add shared content")), [
        { title: m(msg("Current thread")), selected: false },
        { title: m(msg("New chat")), selected: false },
      ]);
      if (choice === 0) {
        await applyShareToTarget(share, decision.activeThreadRef);
        donateThreadShareTarget(decision.activeThreadRef);
        return "applied";
      }
      if (choice < 0) return "cancelled";
      return (await openUntargetedNewChat(share)) ? "applied" : "wait";
    }

    case "new-chat":
      return (await openUntargetedNewChat(share)) ? "applied" : "wait";
  }
}

async function ingestOnce(): Promise<void> {
  const platform = t3Platform();
  let payloads;
  let targetId: string | null = null;
  try {
    payloads = platform.getIncomingSharePayloads();
    targetId = platform.getIncomingShareTargetId() ?? null;
  } catch {
    return;
  }
  if (payloads.length === 0) {
    pendingClearFingerprint = null;
    waitingForTarget = null;
    clearTargetWaitTimer();
    return;
  }

  const parsed = parseIncomingSharePayloads(payloads, targetId);
  if (parsed !== null && parsed.fingerprint !== pendingClearFingerprint) {
    if (waitingForTarget?.fingerprint !== parsed.fingerprint) {
      clearTargetWaitTimer();
    }
    const outcome = await presentShare(parsed);
    if (outcome === "wait") {
      waitingForTarget = parsed;
      if (parsed.target !== null && waitingTargetSinceMs === null) {
        waitingTargetSinceMs = Date.now();
        waitingTargetTimer = setTimeout(() => triggerIngest(), TARGET_RESOLVE_TIMEOUT_MS);
      }
      return;
    }
    pendingClearFingerprint = parsed.fingerprint;
  }

  // Retry a failed clear without importing twice. A later share can have identical content.
  waitingForTarget = null;
  clearTargetWaitTimer();
  if (parsed !== null) await cleanupShareFiles(parsed.allFileURIs);
  try {
    // Both platforms keep one batch. A new share can replace it while we wait for the picker or files.
    const latestPayloads = platform.getIncomingSharePayloads();
    const latestTargetId = platform.getIncomingShareTargetId() ?? null;
    if (
      parsed !== null &&
      incomingShareFingerprint(latestPayloads, latestTargetId) !== parsed.fingerprint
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

  // If a share arrived before environments, threads, or projects loaded, deliver it once ready.
  const stopCatalog = appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, (catalog) => {
    if (catalog.isReady && waitingForTarget !== null) {
      triggerIngest();
    }
  });
  const stopThreads = appAtomRegistry.subscribe(environmentThreadShells.threadShellsAtom, () => {
    if (waitingForTarget?.target?.kind === "thread") {
      triggerIngest();
    }
  });
  const stopProjects = appAtomRegistry.subscribe(environmentProjects.projectsAtom, () => {
    if (waitingForTarget?.target?.kind === "project") {
      triggerIngest();
    }
  });

  const initialTimer = setTimeout(() => triggerIngest(), INITIAL_SHARE_CHECK_DELAY_MS);

  return () => {
    clearTimeout(initialTimer);
    clearTargetWaitTimer();
    stopAppState();
    stopCatalog();
    stopThreads();
    stopProjects();
    try {
      platform.setIncomingShareListener(undefined);
    } catch {}
    installed = false;
  };
}
