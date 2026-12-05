import { useClerk } from "@clerk/react";

import {
  cancelPausedConnectPhoneSignIn,
  clearPendingPhoneSignInReturn,
} from "../../cloud/phoneConnectFlow";
import { isElectron } from "../../env";
import { resolveClerkSignInProps } from "./authRedirect";
import { retryClerkLoad } from "./clerkLoadFailure";

let stopPhoneSignInCancelWatch: (() => void) | null = null;

export function stopPhoneSignInDismissalWatch() {
  stopPhoneSignInCancelWatch?.();
  stopPhoneSignInCancelWatch = null;
}

/**
 * Watches Clerk's SignIn modal and restores phone setup if the user dismisses it without signing
 * in. Browser OAuth navigations unload before removal, leaving return intent intact in
 * sessionStorage; calling `ensurePhoneSignInDismissalWatch` on mount re-attaches the watcher for
 * callback modals such as MFA.
 */
function startClerkSignInModalDismissalWatch(
  container: HTMLDivElement | null,
  readCurrentUserId: () => string | null,
): () => void {
  const isModalPresent = () =>
    (container !== null && container.childElementCount > 0) ||
    document.querySelector(".cl-modalBackdrop") !== null;
  let seenModal = isModalPresent();
  let settled = false;
  let timer: number | null = null;

  const cleanup = () => {
    observer.disconnect();
    window.removeEventListener("beforeunload", handleUnload);
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
    if (container !== null && container.childElementCount === 0) {
      container.remove();
    }
  };

  const handleUnload = () => {
    settled = true;
    cleanup();
  };

  const observer = new MutationObserver(() => {
    if (settled) return;
    if (isModalPresent()) {
      seenModal = true;
      return;
    }
    if (!seenModal) return;
    settled = true;
    observer.disconnect();
    window.removeEventListener("beforeunload", handleUnload);
    if (container !== null) {
      container.remove();
    }
    timer = window.setTimeout(() => {
      timer = null;
      if (stopPhoneSignInCancelWatch === cancel) {
        stopPhoneSignInCancelWatch = null;
      }
      cancelPausedConnectPhoneSignIn(readCurrentUserId());
    }, 0);
  });

  const cancel = () => {
    settled = true;
    cleanup();
  };

  observer.observe(document.body, { childList: true, subtree: true });
  window.addEventListener("beforeunload", handleUnload);
  return cancel;
}

/**
 * Ensures a dismissal watcher is active for a restored pending phone sign-in (for example, when
 * Clerk reopens its modal for MFA after a browser OAuth redirect). Leaves an already-active
 * watcher and host container untouched.
 */
export function ensurePhoneSignInDismissalWatch(
  readCurrentUserId: () => string | null,
): (() => void) | undefined {
  if (stopPhoneSignInCancelWatch !== null) {
    return undefined;
  }
  const stop = startClerkSignInModalDismissalWatch(null, readCurrentUserId);
  stopPhoneSignInCancelWatch = stop;
  return () => {
    if (stopPhoneSignInCancelWatch === stop) {
      stopPhoneSignInCancelWatch = null;
    }
    stop();
  };
}

export function useT3ConnectAuthPrompt() {
  const clerk = useClerk();
  const launchSignIn = () => {
    if (clerk.status === "error") {
      retryClerkLoad();
      return;
    }
    clerk.openSignIn(resolveClerkSignInProps(window.location.href, isElectron));
  };
  const openAuthPrompt = () => {
    stopPhoneSignInDismissalWatch();
    clearPendingPhoneSignInReturn();
    launchSignIn();
  };
  const openAuthPromptForPhoneSetup = () => {
    stopPhoneSignInDismissalWatch();
    if (clerk.status === "error") {
      cancelPausedConnectPhoneSignIn(clerk.user?.id ?? null);
      retryClerkLoad();
      return;
    }
    for (const stale of document.querySelectorAll("[data-t3-phone-sign-in-host='1']")) {
      if (stale.childElementCount === 0) stale.remove();
    }
    const container = document.createElement("div");
    container.dataset.t3PhoneSignInHost = "1";
    document.body.appendChild(container);
    stopPhoneSignInCancelWatch = startClerkSignInModalDismissalWatch(
      container,
      () => clerk.user?.id ?? null,
    );
    try {
      clerk.openSignIn({
        ...resolveClerkSignInProps(window.location.href, isElectron),
        getContainer: () => container,
      });
    } catch {
      stopPhoneSignInDismissalWatch();
      cancelPausedConnectPhoneSignIn(clerk.user?.id ?? null);
    }
  };
  return { openAuthPrompt, openAuthPromptForPhoneSetup };
}
