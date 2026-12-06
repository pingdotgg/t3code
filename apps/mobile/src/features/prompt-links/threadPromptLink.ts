import * as Dialog from "../../components/ui/Dialog";
import type { NavigationState, PartialState } from "@react-navigation/native";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import type { LinkedPrompt } from "@t3tools/shared/promptLinks";
import { parseThreadLinkPrompt } from "@t3tools/shared/promptLinksCopy";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";
import { findStackRoute } from "../../lib/appLinking";
import type { AppWindowId } from "../../lib/appWindows";
import {
  rootNavigationRef,
  rootNavigationWindowId,
  rootNavigationWindowStatus,
} from "../../lib/rootNavigation";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadShells, environmentThreads } from "../../state/threads";
import { applyLinkedPromptToThreadDraft } from "./prompt-link-actions";
import {
  promptLinkNotice,
  promptLinkSearchFromParams,
  stepPendingPromptLink,
} from "./prompt-link-model";

const THREAD_LINK_KEYS = ["prompt"];

type PendingThreadLink = {
  readonly ref: ScopedThreadRef;
  readonly prompt: LinkedPrompt;
  // The window that took the link: its screen lands there, and only that window's state shows it.
  readonly windowId: AppWindowId | null;
};

type PendingThreadLinkEntry = PendingThreadLink & {
  stopWaitingForShell: (() => void) | null;
  stopWaitingForDetail: (() => void) | null;
};

function firstString(value: unknown): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" && first.length > 0 ? first : null;
}

const pendingLinks = new Map<AppWindowId | null, PendingThreadLinkEntry>();

/**
 * `threads/<environment>/<thread>?prompt=…` fills that thread's composer draft. The param is
 * dropped as the link arrives, so the thread screen never sees it and a later visit cannot apply
 * it again. The draft is written only once the thread's screen shows a thread that exists: a
 * screen for an unknown thread replaces itself with a new-thread draft, which drops the link.
 */
export function takeThreadPromptLink(
  state: PartialState<NavigationState> | undefined,
  windowId = rootNavigationWindowId(),
): PartialState<NavigationState> | undefined {
  if (!state) return state;
  const index = state.routes.findIndex((route) => route.name === "Thread");
  const route = state.routes[index];
  const params = route?.params as Readonly<Record<string, unknown>> | undefined;
  const search = promptLinkSearchFromParams(params, THREAD_LINK_KEYS);
  if (!route || !params || search === null) return state;
  // A newer link replaces only this window's waiting link, even when it turns out to be invalid.
  dropPendingLink(windowId);
  const { prompt: _prompt, ...rest } = params;
  const routes = state.routes.slice();
  routes[index] = { ...route, params: rest };
  const nextState = { ...state, routes };

  const environmentId = firstString(params.environmentId);
  const threadId = firstString(params.threadId);
  if (environmentId === null || threadId === null) return nextState;
  const parsed = parseThreadLinkPrompt(search, m);
  if (!parsed.ok) {
    Dialog.alert(m(msg("Could not open link")), parsed.error);
    return nextState;
  }
  if (parsed.value !== null) {
    pendingLinks.set(windowId, {
      ref: { environmentId: EnvironmentId.make(environmentId), threadId: ThreadId.make(threadId) },
      prompt: parsed.value,
      windowId,
      stopWaitingForShell: null,
      stopWaitingForDetail: null,
    });
  }
  return nextState;
}

/** Wired to the navigation container's state changes. */
export function resolvePendingThreadPromptLink(
  state: NavigationState | undefined,
  windowId: AppWindowId | null = rootNavigationWindowId(),
): void {
  for (const ownerId of pendingLinks.keys()) {
    if (rootNavigationWindowStatus(ownerId) === "closed") dropPendingLink(ownerId);
  }
  const entry = pendingLinks.get(windowId);
  if (entry === undefined) return;
  const owner = rootNavigationWindowStatus(entry.windowId);
  if (owner === "closed") dropPendingLink(entry.windowId);
  if (owner !== "current") return;
  const { ref } = entry;
  // A subagent thread the environment's list leaves out gets a shell once the screen mounts its
  // family. An archived thread never does; the screen shows it from its detail.
  const shellAtom = environmentThreadShells.threadShellAtom(ref);
  const detailAtom = environmentThreads.stateAtom(ref.environmentId, ref.threadId);
  // Read detail only while the screen holds it: opening it here for an unknown thread would keep
  // retrying with no screen to close it.
  const screenHoldsDetail = appAtomRegistry.getNodes().has(detailAtom);
  const step = stepPendingPromptLink(entry, {
    screenOnStack:
      findStackRoute(
        state,
        "Thread",
        (params) =>
          firstString(params?.environmentId) === ref.environmentId &&
          firstString(params?.threadId) === ref.threadId,
      ) !== undefined,
    ready:
      appAtomRegistry.get(shellAtom) !== null ||
      (screenHoldsDetail && detailLoaded(appAtomRegistry.get(detailAtom))),
  });
  if (step.pending === null) dropPendingLink(entry.windowId);
  if (step.resolve !== null) {
    const { prompt } = step.resolve;
    void applyLinkedPromptToThreadDraft(
      scopedThreadKey(ref.environmentId, ref.threadId),
      prompt,
      promptLinkNotice({ hiddenCharacters: prompt.hiddenCharacters }),
    );
  } else if (step.pending !== null) {
    entry.stopWaitingForShell ??= appAtomRegistry.subscribe(shellAtom, (shell) => {
      if (shell !== null) {
        resolvePendingThreadPromptLink(rootNavigationRef.getRootState(), entry.windowId);
      }
    });
    if (screenHoldsDetail) {
      entry.stopWaitingForDetail ??= appAtomRegistry.subscribe(detailAtom, (detail) => {
        if (detailLoaded(detail)) {
          resolvePendingThreadPromptLink(rootNavigationRef.getRootState(), entry.windowId);
        }
      });
    }
  }
}

function detailLoaded(
  result: AsyncResult.AsyncResult<{ readonly data: Option.Option<unknown> }, unknown>,
): boolean {
  return Option.isSome(Option.flatMap(AsyncResult.value(result), (state) => state.data));
}

function dropPendingLink(windowId: AppWindowId | null): void {
  const entry = pendingLinks.get(windowId);
  if (!entry) return;
  pendingLinks.delete(windowId);
  entry.stopWaitingForShell?.();
  entry.stopWaitingForDetail?.();
}
