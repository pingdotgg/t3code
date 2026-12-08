import type { DesktopBridge, DesktopProfilesState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { appAtomRegistry } from "~/rpc/atomRegistry";

import { m } from "../i18n/messages";

type DesktopProfilesBridge = NonNullable<DesktopBridge["profiles"]>;

export const PROFILE_COLORS = [
  "#8b5cf6",
  "#f59e0b",
  "#14b8a6",
  "#ef4444",
  "#3b82f6",
  "#ec4899",
  "#22c55e",
  "#71717a",
] as const;

class DesktopProfilesUnavailableError extends Schema.TaggedError<DesktopProfilesUnavailableError>()(
  "DesktopProfilesUnavailableError",
  {},
) {
  override get message(): string {
    return m(msg("Profiles are unavailable."));
  }
}

class DesktopProfilesLoadError extends Schema.TaggedError<DesktopProfilesLoadError>()(
  "DesktopProfilesLoadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return m(msg("Failed to load profiles."));
  }
}

export function getDesktopProfilesBridge(): DesktopProfilesBridge | undefined {
  return typeof window === "undefined" ? undefined : window.desktopBridge?.profiles;
}

const loadDesktopProfilesState = Effect.fn("loadDesktopProfilesState")(function* () {
  const bridge = getDesktopProfilesBridge();
  if (!bridge) {
    return yield* new DesktopProfilesUnavailableError();
  }
  return yield* Effect.tryPromise({
    try: (): Promise<DesktopProfilesState> => bridge.getState(),
    catch: (cause) => new DesktopProfilesLoadError({ cause }),
  });
});

// Atom.windowFocusSignal follows visibilitychange, which never fires when the user moves
// between two visible profile windows; window focus does.
const windowFocusedSignal = Atom.readable((get) => {
  if (typeof window === "undefined") return 0;
  let count = 0;
  const update = () => get.setSelf(++count);
  window.addEventListener("focus", update);
  get.addFinalizer(() => window.removeEventListener("focus", update));
  return count;
});

export const desktopProfilesStateAtom = Atom.make(loadDesktopProfilesState()).pipe(
  // Other windows open and close profiles, so revalidate on remount and on focus.
  Atom.keepAlive,
  Atom.swr({
    staleTime: 2_000,
    revalidateOnMount: true,
    revalidateOnFocus: true,
    focusSignal: windowFocusedSignal,
  }),
  Atom.withLabel("desktop:profiles:load"),
);

export function refreshDesktopProfilesState(): void {
  appAtomRegistry.refresh(desktopProfilesStateAtom);
}

export function profileInitial(name: string): string {
  return Array.from(name.trim())[0]?.toLocaleUpperCase() ?? "?";
}
