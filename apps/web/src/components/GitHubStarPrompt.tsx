import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import { StarIcon } from "lucide-react";

import { environmentCatalog } from "../connection/catalog";
import {
  getLocalStorageItem,
  setLocalStorageItem,
  subscribeLocalStorageKey,
} from "../hooks/useLocalStorage";
import {
  ensureClientSettingsHydrated,
  getClientSettings,
  isClientSettingsHydrated,
  persistClientSettingsUpdate,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
} from "../hooks/useSettings";
import { m } from "../i18n/messages";
import { readLocalApi } from "../localApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readThreadShells } from "../state/entities";
import { serverEnvironment } from "../state/server";
import { environmentSession, sessionHasScope } from "../state/session";
import { sourceControlEnvironment } from "../state/sourceControl";
import { toastManager } from "./ui/toast";

// Separate keys so a count written by another tab can never undo a dismissal.
const SENT_KEY = "t3code:github-star-prompt:sent";
const FIRST_SENT_AT_KEY = "t3code:github-star-prompt:first-sent-at";
const DISMISSED_KEY = "t3code:github-star-prompt:dismissed";
const REPOSITORY = "pingdotgg/t3code";
const MIN_PROMPTS = 10;
const IDLE_MS = 30_000;
// User-driven actions (send, navigate, type, scroll) start with one of these; touch fires pointerdown.
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "focus"] as const;

interface StarPromptServer {
  readonly environmentId: EnvironmentId;
  /** Null while disconnected. */
  readonly generation: number | null;
  /** Null until the server's settings load. */
  readonly dismissed: boolean | null;
  readonly canWriteSettings: boolean;
}

const starPromptServersAtom = Atom.make((get): ReadonlyArray<StarPromptServer> =>
  [...get(environmentCatalog.catalogValueAtom).entries.keys()].map((environmentId) => ({
    environmentId,
    generation: Option.match(AsyncResult.value(get(environmentCatalog.stateAtom(environmentId))), {
      onNone: () => null,
      onSome: (connection) => (connection.phase === "connected" ? connection.generation : null),
    }),
    dismissed:
      get(serverEnvironment.settingsValueAtom(environmentId))?.githubStarPromptDismissed ?? null,
    canWriteSettings: sessionHasScope(
      get(environmentSession.sessionStateAtom(environmentId)),
      AuthSettingsWriteScope,
    ),
  })),
).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("web-github-star-prompt-servers"));

let shownThisSession = false;
let promptCheckInFlight = false;
// Holds the dismissal when no store can save it.
let dismissedThisSession = false;
let activeToastId: string | null = null;
let clientSettingsWriteInFlight = false;
// One write per connection: a server too old to know the field accepts the patch and drops it.
const stampedGenerations = new Map<EnvironmentId, number>();

function readLocalStorageDismissed(): boolean {
  try {
    return getLocalStorageItem(DISMISSED_KEY, Schema.Boolean) === true;
  } catch {
    return false;
  }
}

function isDismissedAnywhere(): boolean {
  return (
    dismissedThisSession ||
    readLocalStorageDismissed() ||
    getClientSettings().githubStarPromptDismissed ||
    appAtomRegistry.get(starPromptServersAtom).some((server) => server.dismissed === true)
  );
}

// Asking before a connected server reports its settings could repeat a prompt it already dismissed.
function isWaitingForServerSettings(): boolean {
  return appAtomRegistry
    .get(starPromptServersAtom)
    .some((server) => server.generation !== null && server.dismissed === null);
}

/** Copies a dismissal found in any store to local storage, client settings, and every connected server. */
function syncDismissal(): void {
  if (!isDismissedAnywhere()) return;
  dismissedThisSession = true;
  if (!readLocalStorageDismissed()) {
    try {
      setLocalStorageItem(DISMISSED_KEY, true, Schema.Boolean);
    } catch {}
  }
  // A write before hydration would start it, and a failed hydration notifies this listener again.
  if (
    isClientSettingsHydrated() &&
    !getClientSettings().githubStarPromptDismissed &&
    !clientSettingsWriteInFlight
  ) {
    clientSettingsWriteInFlight = true;
    void persistClientSettingsUpdate((current) => ({ ...current, githubStarPromptDismissed: true }))
      .catch(() => undefined)
      .finally(() => {
        clientSettingsWriteInFlight = false;
      });
  }
  for (const { environmentId, generation, dismissed, canWriteSettings } of appAtomRegistry.get(
    starPromptServersAtom,
  )) {
    if (generation === null || dismissed !== false || !canWriteSettings) continue;
    if (stampedGenerations.get(environmentId) === generation) continue;
    stampedGenerations.set(environmentId, generation);
    void runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch: { githubStarPromptDismissed: true } } },
      { label: "dismiss GitHub star prompt", reportFailure: false, reportDefect: false },
    );
  }
  if (activeToastId !== null) {
    const id = activeToastId;
    activeToastId = null;
    toastManager.close(id);
  }
}

function dismiss(): void {
  dismissedThisSession = true;
  syncDismissal();
}

/** Keeps a dismissal from any tab, client, or server in sync with the others while the app runs. */
export function startGitHubStarPromptSync(): () => void {
  const unsubscribes = [
    appAtomRegistry.subscribe(starPromptServersAtom, syncDismissal),
    subscribeClientSettings(syncDismissal),
    subscribeClientSettingsHydration(syncDismissal),
    subscribeLocalStorageKey(DISMISSED_KEY, syncDismissal),
  ];
  syncDismissal();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}

// Every close path (buttons, swipe, Escape, cross-tab sync) runs `onClose`; `dismiss` is idempotent.
function showStarPrompt(environmentId: EnvironmentId) {
  let closed = false;
  const close = () => toastManager.close(id);
  const openInBrowser = () => {
    close();
    void readLocalApi()
      ?.shell.openExternal(`https://github.com/${REPOSITORY}`)
      .catch(() => undefined);
  };
  const starInPlace = async () => {
    toastManager.update(id, { actionProps: { children: m(msg("Starring…")), disabled: true } });
    if (await starRepository(environmentId)) {
      if (closed) return;
      if (activeToastId === id) activeToastId = null;
      // Thank them in place: a closing and opening toast would slide under the confetti.
      dismiss();
      toastManager.update(id, {
        type: "success",
        title: m(msg("Thanks for the star!")),
        description: m(msg("It really helps T3 Code grow.")),
        timeout: 5_000,
        actionProps: undefined,
        data: {},
      });
      celebrate();
      return;
    }
    if (closed) return;
    // Browsers block new tabs once the click's activation expires; desktop opens through its bridge.
    if (window.desktopBridge || navigator.userActivation?.isActive !== false)
      return openInBrowser();
    toastManager.update(id, {
      actionProps: { children: m(msg("Open GitHub")), onClick: openInBrowser },
    });
  };
  const id = toastManager.add({
    title: m(msg("Enjoying T3 Code?")),
    description: m(msg("Give us a star on GitHub to let us know!")),
    timeout: 0,
    onClose: () => {
      closed = true;
      if (activeToastId === id) activeToastId = null;
      dismiss();
    },
    actionProps: { children: m(msg("Star on GitHub")), onClick: () => void starInPlace() },
    data: {
      actionLayout: "stacked-end",
      leadingIcon: <StarIcon aria-hidden className="size-4 text-warning-foreground" />,
      secondaryActionProps: { children: m(msg("Dismiss")), onClick: close },
      secondaryActionVariant: "ghost",
    },
  });
  activeToastId = id ?? null;
}

// One burst out of the toast. The library loads only here, and its canvas stops when done.
function celebrate() {
  void import("canvas-confetti")
    .then(({ default: confetti }) =>
      confetti({
        particleCount: 160,
        spread: 360,
        startVelocity: 38,
        gravity: 1.6,
        ticks: 140,
        origin: { x: 0.83, y: 0.15 },
        disableForReducedMotion: true,
      }),
    )
    .catch(() => undefined);
}

// Resolves after IDLE_MS without input while this window has focus.
function waitForIdle() {
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const restart = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        // Input inside another app or an embedded frame never reaches us; the next focus restarts.
        if (!document.hasFocus() || document.activeElement?.matches("iframe, webview")) return;
        for (const type of ACTIVITY_EVENTS) window.removeEventListener(type, restart, true);
        resolve();
      }, IDLE_MS);
    };
    for (const type of ACTIVITY_EVENTS) {
      window.addEventListener(type, restart, { capture: true, passive: true });
    }
    restart();
  });
}

// The server's GitHub account stands in for the user's; it may not be theirs on a shared server.
const starInput = (environmentId: EnvironmentId) => ({
  environmentId,
  input: {
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    repository: REPOSITORY,
  },
});

async function alreadyStarred(environmentId: EnvironmentId) {
  const result = await runAtomCommand(
    appAtomRegistry,
    sourceControlEnvironment.checkStarred,
    starInput(environmentId),
    { label: "check GitHub star", reportFailure: false, reportDefect: false },
  );
  return result._tag === "Success" ? result.value : undefined;
}

async function starRepository(environmentId: EnvironmentId) {
  const result = await runAtomCommand(
    appAtomRegistry,
    sourceControlEnvironment.star,
    starInput(environmentId),
    { label: "star on GitHub", reportFailure: false, reportDefect: false },
  );
  return result._tag === "Success" && result.value;
}

/** Ask only after ten sends spanning at least two local calendar days. */
export async function recordPromptSent(environmentId: EnvironmentId): Promise<void> {
  if (shownThisSession || promptCheckInFlight || isDismissedAnywhere()) return;
  try {
    const sent = (getLocalStorageItem(SENT_KEY, Schema.Number) ?? 0) + 1;
    setLocalStorageItem(SENT_KEY, sent, Schema.Number);
    const firstSentAt = getLocalStorageItem(FIRST_SENT_AT_KEY, Schema.Number);
    if (firstSentAt === null) {
      setLocalStorageItem(FIRST_SENT_AT_KEY, Date.now(), Schema.Number);
      return;
    }
    if (sent < MIN_PROMPTS || firstSentAt >= new Date().setHours(0, 0, 0, 0)) return;
  } catch {
    // Storage that cannot be read or written cannot track prompt counts reliably, so never ask.
    return;
  }
  promptCheckInFlight = true;
  try {
    const canAsk = () => !isDismissedAnywhere() && !isWaitingForServerSettings();
    const hydrated = await ensureClientSettingsHydrated().then(
      () => true,
      () => false,
    );
    if (!hydrated || !canAsk()) return;
    const starred = await alreadyStarred(environmentId);
    if (starred === undefined) return;
    if (starred) return dismiss();
    await waitForIdle();
    // Another tab or server can dismiss while the check or the idle wait runs.
    if (!canAsk()) return;
    if (
      readThreadShells().some(
        (thread) => thread.connectionPhase === "connected" && isThreadWorking(thread),
      )
    )
      return;
    shownThisSession = true;
    showStarPrompt(environmentId);
  } finally {
    promptCheckInFlight = false;
  }
}
