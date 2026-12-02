import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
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
import { serverEnvironment } from "../state/server";
import { environmentSession, sessionHasScope } from "../state/session";
import { sourceControlEnvironment } from "../state/sourceControl";
import { toastManager } from "./ui/toast";

// Separate keys so a count written by another tab can never undo a dismissal.
const SENT_KEY = "t3code:github-star-prompt:sent";
const DISMISSED_KEY = "t3code:github-star-prompt:dismissed";
const REPOSITORY = "pingdotgg/t3code";
const PROMPTS_BEFORE_ASKING = 5;
const IDLE_MS = 30_000;
const TRANSIENT_RETRY_DELAYS_MS = [2_000, 10_000, 30_000] as const;
// User-driven actions (send, navigate, type, scroll) start with one of these; touch fires pointerdown.
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "focus"] as const;

interface StarPromptEnvironmentTarget {
  readonly environmentId: EnvironmentId;
  readonly generation: number | null;
  readonly settingsLoaded: boolean;
  readonly dismissed: boolean;
  readonly canWriteSettings: boolean;
}

function sameEnvironmentTargets(
  left: ReadonlyArray<StarPromptEnvironmentTarget>,
  right: ReadonlyArray<StarPromptEnvironmentTarget>,
): boolean {
  return (
    left.length === right.length &&
    left.every((target, index) => {
      const other = right[index]!;
      return (
        target.environmentId === other.environmentId &&
        target.generation === other.generation &&
        target.settingsLoaded === other.settingsLoaded &&
        target.dismissed === other.dismissed &&
        target.canWriteSettings === other.canWriteSettings
      );
    })
  );
}

const starPromptEnvironmentsAtom = Atom.make((get): ReadonlyArray<StarPromptEnvironmentTarget> =>
  [...get(environmentCatalog.catalogValueAtom).entries.keys()].flatMap((environmentId) => {
    const settings = get(serverEnvironment.settingsValueAtom(environmentId));
    const generation = Option.match(
      AsyncResult.value(get(environmentCatalog.stateAtom(environmentId))),
      {
        onNone: () => null,
        onSome: (connection) => (connection.phase === "connected" ? connection.generation : null),
      },
    );
    if (settings === null && generation === null) return [];
    const canWriteSettings = sessionHasScope(
      get(environmentSession.sessionStateAtom(environmentId)),
      AuthSettingsWriteScope,
    );
    return [
      {
        environmentId,
        generation,
        settingsLoaded: settings !== null,
        dismissed: settings?.githubStarPromptDismissed === true,
        canWriteSettings,
      },
    ];
  }),
).pipe(
  Atom.withEquality(sameEnvironmentTargets),
  Atom.withLabel("web-github-star-prompt-environments"),
);

let shownThisSession = false;
let dismissedThisSession = false;
let syncToken = 0;
let clientSettingsPersistPromise: Promise<boolean> | null = null;
const inFlightServerSyncs = new Set<EnvironmentId>();
// Servers that accept the patch but drop the unknown field are retried only on a new connection.
const unsupportedSyncGenerations = new Map<EnvironmentId, number>();
const transientRetryState = new Map<
  EnvironmentId,
  {
    readonly generation: number;
    readonly attempts: number;
    timer: ReturnType<typeof setTimeout> | null;
    readonly exhausted: boolean;
  }
>();

function clearTransientRetry(environmentId: EnvironmentId): void {
  const entry = transientRetryState.get(environmentId);
  if (!entry) return;
  if (entry.timer !== null) clearTimeout(entry.timer);
  transientRetryState.delete(environmentId);
}

function clearAllTransientRetries(): void {
  for (const entry of transientRetryState.values()) {
    if (entry.timer !== null) clearTimeout(entry.timer);
  }
  transientRetryState.clear();
}

function scheduleTransientRetry(environmentId: EnvironmentId, generation: number): void {
  const existing = transientRetryState.get(environmentId);
  const attempts = existing?.generation === generation ? existing.attempts : 0;
  const delayMs = TRANSIENT_RETRY_DELAYS_MS[attempts];
  if (existing?.timer != null) clearTimeout(existing.timer);
  if (delayMs === undefined) {
    transientRetryState.set(environmentId, { generation, attempts, timer: null, exhausted: true });
    return;
  }
  const timer = setTimeout(() => {
    const current = transientRetryState.get(environmentId);
    if (!current || current.generation !== generation) return;
    current.timer = null;
    syncDismissal();
  }, delayMs);
  transientRetryState.set(environmentId, {
    generation,
    attempts: attempts + 1,
    timer,
    exhausted: false,
  });
}

function readLocalStorageDismissed(): boolean {
  try {
    return getLocalStorageItem(DISMISSED_KEY, Schema.Boolean) === true;
  } catch {
    return false;
  }
}

function isDismissedAnywhere(): boolean {
  if (dismissedThisSession) return true;
  if (readLocalStorageDismissed()) return true;
  if (getClientSettings().githubStarPromptDismissed) return true;
  return appAtomRegistry.get(starPromptEnvironmentsAtom).some((target) => target.dismissed);
}

function hasPendingConnectedServerSettings(): boolean {
  return appAtomRegistry
    .get(starPromptEnvironmentsAtom)
    .some((target) => target.generation !== null && !target.settingsLoaded);
}

function writeLocalStorageDismissed(): boolean {
  try {
    setLocalStorageItem(DISMISSED_KEY, true, Schema.Boolean);
    return true;
  } catch {
    return false;
  }
}

function persistClientSettingsDismissed(): Promise<boolean> {
  if (getClientSettings().githubStarPromptDismissed) return Promise.resolve(true);
  if (clientSettingsPersistPromise) return clientSettingsPersistPromise;
  const pending = persistClientSettingsUpdate((current) =>
    current.githubStarPromptDismissed ? current : { ...current, githubStarPromptDismissed: true },
  )
    .then(
      () => true,
      () => false,
    )
    .finally(() => {
      if (clientSettingsPersistPromise === pending) clientSettingsPersistPromise = null;
    });
  clientSettingsPersistPromise = pending;
  return pending;
}

function stampConnectedServers(): ReadonlyArray<Promise<boolean>> {
  const targets = appAtomRegistry.get(starPromptEnvironmentsAtom).filter((target) => {
    if (
      target.generation === null ||
      !target.settingsLoaded ||
      !target.canWriteSettings ||
      target.dismissed ||
      inFlightServerSyncs.has(target.environmentId) ||
      unsupportedSyncGenerations.get(target.environmentId) === target.generation
    ) {
      return false;
    }
    const retry = transientRetryState.get(target.environmentId);
    if (retry !== undefined && retry.generation !== target.generation) {
      clearTransientRetry(target.environmentId);
    } else if (retry !== undefined && (retry.timer !== null || retry.exhausted)) {
      return false;
    }
    return true;
  });
  return targets.map(async ({ environmentId, generation }) => {
    const token = syncToken;
    let recheckAfterClear = false;
    inFlightServerSyncs.add(environmentId);
    try {
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        { environmentId, input: { patch: { githubStarPromptDismissed: true } } },
        { label: "dismiss GitHub star prompt", reportFailure: false, reportDefect: false },
      );
      if (syncToken !== token) return false;
      const current = appAtomRegistry
        .get(starPromptEnvironmentsAtom)
        .find((target) => target.environmentId === environmentId);
      const generationChanged =
        current !== undefined && current.generation !== null && current.generation !== generation;
      if (result._tag !== "Success") {
        if (generationChanged) {
          recheckAfterClear = true;
        } else {
          scheduleTransientRetry(environmentId, generation!);
        }
        return false;
      }
      clearTransientRetry(environmentId);
      if (result.value.githubStarPromptDismissed === true) {
        unsupportedSyncGenerations.delete(environmentId);
        if (generationChanged && !current.dismissed) recheckAfterClear = true;
        return true;
      }
      unsupportedSyncGenerations.set(environmentId, generation!);
      if (generationChanged) recheckAfterClear = true;
      return false;
    } finally {
      inFlightServerSyncs.delete(environmentId);
      if (recheckAfterClear && syncToken === token) syncDismissal();
    }
  });
}

function anyResolvedTrue(promises: ReadonlyArray<Promise<boolean>>): Promise<boolean> {
  if (promises.length === 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    let remaining = promises.length;
    for (const promise of promises) {
      void promise.then((ok) => {
        if (ok) resolve(true);
        else if (--remaining === 0) resolve(false);
      });
    }
  });
}

async function persistDismissal(): Promise<boolean> {
  const savedLocalStorage = writeLocalStorageDismissed();
  // Start server writes before client settings so subscriber notifications cannot claim them first.
  const serverPromises = stampConnectedServers();
  const clientPromise = persistClientSettingsDismissed();
  if (savedLocalStorage) {
    dismissedThisSession = true;
    return true;
  }
  const saved = await anyResolvedTrue([clientPromise, ...serverPromises]);
  if (saved) dismissedThisSession = true;
  return saved;
}

function syncDismissal(): void {
  if (!isDismissedAnywhere()) return;
  dismissedThisSession = true;
  if (!readLocalStorageDismissed()) writeLocalStorageDismissed();
  void stampConnectedServers();
  if (isClientSettingsHydrated() && !getClientSettings().githubStarPromptDismissed) {
    void persistClientSettingsDismissed();
  }
}

/** Propagates a star-prompt dismissal across local storage, client settings, and every server in the fleet. */
export function startGitHubStarPromptSync(): () => void {
  syncToken += 1;
  const unsubscribes = [
    appAtomRegistry.subscribe(starPromptEnvironmentsAtom, syncDismissal),
    subscribeClientSettings(syncDismissal),
    subscribeClientSettingsHydration(syncDismissal),
    subscribeLocalStorageKey(DISMISSED_KEY, syncDismissal),
  ];
  syncDismissal();
  return () => {
    syncToken += 1;
    clearAllTransientRetries();
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}

function showStarPrompt(environmentId: EnvironmentId) {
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
      // Thank them in place: a closing and opening toast would slide under the confetti.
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
    actionProps: { children: m(msg("Star on GitHub")), onClick: () => void starInPlace() },
    data: {
      actionLayout: "stacked-end",
      leadingIcon: <StarIcon aria-hidden className="size-4 text-warning-foreground" />,
      secondaryActionProps: { children: m(msg("Dismiss")), onClick: close },
      secondaryActionVariant: "ghost",
    },
  });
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

/**
 * Counts a sent prompt. After more than five, asks once for a star once the user is idle,
 * unless dismissed anywhere in client settings, local storage, or any server in the fleet,
 * or the environment's GitHub account already starred the repo.
 */
export async function recordPromptSent(environmentId: EnvironmentId): Promise<void> {
  if (shownThisSession) return;
  if (isDismissedAnywhere()) {
    syncDismissal();
    return;
  }
  try {
    await ensureClientSettingsHydrated();
  } catch {
    return;
  }
  if (shownThisSession) return;
  if (isDismissedAnywhere()) {
    syncDismissal();
    return;
  }
  if (
    appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId)) === null ||
    hasPendingConnectedServerSettings()
  ) {
    return;
  }
  try {
    const sent = (getLocalStorageItem(SENT_KEY, Schema.Number) ?? 0) + 1;
    setLocalStorageItem(SENT_KEY, sent, Schema.Number);
    if (sent <= PROMPTS_BEFORE_ASKING) return;
  } catch {
    // Storage that cannot be read or written cannot track prompt counts reliably, so never ask.
    return;
  }
  shownThisSession = true;
  const starred = await alreadyStarred(environmentId);
  if (starred === undefined) return;
  if (starred) {
    await persistDismissal();
    return;
  }
  await waitForIdle();
  if (isDismissedAnywhere()) {
    syncDismissal();
    return;
  }
  if (hasPendingConnectedServerSettings()) return;
  if (!(await persistDismissal())) return;
  showStarPrompt(environmentId);
}
