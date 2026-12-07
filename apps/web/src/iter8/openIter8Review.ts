import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { PreviewSessionSnapshot, ScopedThreadRef } from "@t3tools/contracts";
import { iter8PageAddress } from "@t3tools/shared/preview";
import { msg } from "gt-react";

import { canOpenLinksInApp } from "~/browser/browserLinkTarget";
import { type OpenPreviewMutation, openUrlInPreview } from "~/browser/openFileInPreview";
import { previewBridge } from "~/components/preview/previewBridge";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { recordVisitForThread } from "~/browserHistoryStore";
import { m } from "~/i18n/messages";
import {
  previewNavStatus,
  readThreadPreviewState,
  rememberPreviewUrl,
  setActivePreviewTab,
} from "~/previewStateStore";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";
import { rightPanelHostRef, useRightPanelStore } from "~/rightPanelStore";

export type OpenPreviewCommand = OpenPreviewMutation;

export type OpenIter8ReviewResult =
  | { readonly kind: "opened"; readonly tabId: string }
  | { readonly kind: "unavailable"; readonly reason: "no-preview" | "not-a-page" }
  | { readonly kind: "failed"; readonly message: string };

// Opens for one thread and origin run one at a time, so the second finds the first's tab.
const pendingOpens = new Map<string, Promise<unknown>>();

function dockedTabOnOrigin(
  threadRef: ScopedThreadRef,
  origin: string,
): { readonly snapshot: PreviewSessionSnapshot; readonly url: string } | null {
  const surfaces = useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]?.surfaces;
  const state = readThreadPreviewState(threadRef);
  for (const surface of surfaces ?? []) {
    if (surface.kind !== "preview" || surface.resourceId === null) continue;
    const snapshot = state.sessions[surface.resourceId];
    if (snapshot === undefined) continue;
    const status = previewNavStatus(snapshot, state.desktopByTabId[snapshot.tabId] ?? null);
    if (status._tag === "Idle") continue;
    if (iter8PageAddress(status.url)?.origin === origin) return { snapshot, url: status.url };
  }
  return null;
}

async function openOnce(input: {
  readonly threadRef: ScopedThreadRef;
  readonly url: string;
  readonly origin: string;
  readonly openPreview: OpenPreviewCommand;
}): Promise<OpenIter8ReviewResult> {
  const hostRef = rightPanelHostRef(input.threadRef);
  const docked = dockedTabOnOrigin(hostRef, input.origin);
  // A hidden server-run tab can only navigate through its mounted stream surface, so a different path opens a new tab.
  if (docked !== null && (docked.url === input.url || docked.snapshot.runtime !== "server")) {
    const { snapshot, url } = docked;
    if (url !== input.url && previewBridge !== null) {
      await previewBridge.navigate(
        previewRuntimeTabId(hostRef, readThreadPreviewState(hostRef).serverEpoch, snapshot.tabId),
        input.url,
      );
      rememberPreviewUrl(hostRef, input.url);
    }
    setActivePreviewTab(hostRef, snapshot.tabId);
    useRightPanelStore.getState().openBrowser(hostRef, snapshot.tabId);
    return { kind: "opened", tabId: snapshot.tabId };
  }

  const opened = { tabId: null as string | null };
  const result = await openUrlInPreview({
    threadRef: input.threadRef,
    url: input.url,
    background: false,
    openPreview: async (command) => {
      const response = await input.openPreview(command);
      if (response._tag === "Success") opened.tabId = response.value.tabId;
      return response;
    },
  });
  if (result._tag === "Success" && opened.tabId !== null) {
    recordVisitForThread(input.threadRef, input.url);
    return { kind: "opened", tabId: opened.tabId };
  }
  if (isAtomCommandInterrupted(result)) {
    return { kind: "failed", message: m(msg("Opening the page was interrupted.")) };
  }
  const failure = result._tag === "Failure" ? squashAtomCommandFailure(result) : null;
  return {
    kind: "failed",
    message:
      failure instanceof Error && failure.message.trim() !== ""
        ? failure.message
        : m(msg("The page could not be opened.")),
  };
}

/** Opens an iter8 page in the thread's docked preview. It never floats the page or leaves for the system browser. */
export async function openIter8Review(input: {
  readonly threadRef: ScopedThreadRef;
  readonly url: string;
  readonly openPreview: OpenPreviewCommand;
}): Promise<OpenIter8ReviewResult> {
  const address = iter8PageAddress(input.url);
  if (address === null) return { kind: "unavailable", reason: "not-a-page" };
  if (!canOpenLinksInApp(input.threadRef)) return { kind: "unavailable", reason: "no-preview" };

  const key = `${scopedThreadKey(rightPanelHostRef(input.threadRef))}\n${address.origin}`;
  const run = (pendingOpens.get(key) ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => openOnce({ ...input, origin: address.origin }));
  pendingOpens.set(key, run);
  try {
    return await run;
  } finally {
    if (pendingOpens.get(key) === run) pendingOpens.delete(key);
  }
}

export function useOpenIter8Review(
  threadRef: ScopedThreadRef,
): (url: string) => Promise<OpenIter8ReviewResult> {
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  return (url) => openIter8Review({ threadRef, url, openPreview });
}
