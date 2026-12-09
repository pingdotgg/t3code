import {
  mountBootDraftComposer,
  scheduleInitialBootReveal,
  teardownBootDraftComposer,
} from "./bootComposerHandoff";
import { showBootError } from "./lib/bootError";
import { chunkLoadState, handleChunkLoadErrors } from "./lib/chunkReloadGuard";

handleChunkLoadErrors();

// Safari has no Symbol.dispose, so a lowered `using` finds no disposer there and throws.
for (const name of ["dispose", "asyncDispose"] as const) {
  if (!(name in Symbol)) {
    Object.defineProperty(Symbol, name, { value: Symbol.for(`Symbol.${name}`) });
  }
}

let triggerImmediateHydrate: (() => void) | null = null;
let extendHydrateForTyping: (() => void) | null = null;
let updateCompositionState: ((composing: boolean) => void) | null = null;
const mountedBootDraftComposer = mountBootDraftComposer({
  onImmediateHydrate: () => triggerImmediateHydrate?.(),
  onTypingActivity: () => extendHydrateForTyping?.(),
  onCompositionChange: (composing) => updateCompositionState?.(composing),
});
if (mountedBootDraftComposer) {
  scheduleInitialBootReveal();
}

function loadMain(): Promise<void> {
  // Shared dev chunks need the React refresh preamble first. Catch failures before React mounts.
  return import("./main")
    .then(({ startup }) => startup)
    .catch((error: unknown) => {
      teardownBootDraftComposer();
      if (!chunkLoadState.reloadScheduled) showBootError(error);
    });
}

// Keep the main thread unblocked right after the interactive boot Draft Hero paints so initial
// keystrokes echo at 60Hz before full React/TipTap hydration evaluates; submit, shortcuts, file
// pastes, or shell clicks flush immediately, active typing extends up to 600ms, and IME
// composition holds hydration up to a bounded safety cap so composition is never aborted.
const BOOT_HYDRATE_IDLE_MS = 180;
const BOOT_HYDRATE_TYPING_DEBOUNCE_MS = 160;
const BOOT_HYDRATE_MAX_WAIT_MS = 600;
const BOOT_HYDRATE_COMPOSITION_MAX_WAIT_MS = 4_000;

export const boot: Promise<void> = mountedBootDraftComposer
  ? new Promise<void>((resolve) => {
      let started = false;
      let isComposing = false;
      let compositionStartedAt: number | null = null;
      let frameA: number | null = null;
      let frameB: number | null = null;
      let timer: number | null = null;
      let paintedAt: number | null = null;
      const nowMs = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
      const start = () => {
        if (started) return;
        started = true;
        triggerImmediateHydrate = null;
        extendHydrateForTyping = null;
        updateCompositionState = null;
        if (frameA !== null && typeof window.cancelAnimationFrame === "function") {
          window.cancelAnimationFrame(frameA);
        }
        if (frameB !== null && typeof window.cancelAnimationFrame === "function") {
          window.cancelAnimationFrame(frameB);
        }
        if (timer !== null) {
          window.clearTimeout(timer);
        }
        void loadMain().finally(resolve);
      };
      const schedule = (delayMs: number) => {
        if (started) return;
        if (timer !== null) {
          window.clearTimeout(timer);
        }
        const now = nowMs();
        if (isComposing) {
          const compositionOrigin = compositionStartedAt ?? now;
          const compositionRemaining = Math.max(
            0,
            BOOT_HYDRATE_COMPOSITION_MAX_WAIT_MS - (now - compositionOrigin),
          );
          timer = window.setTimeout(start, compositionRemaining);
          return;
        }
        const origin = paintedAt ?? now;
        const remaining = Math.max(0, BOOT_HYDRATE_MAX_WAIT_MS - (now - origin));
        timer = window.setTimeout(start, Math.min(delayMs, remaining));
      };
      triggerImmediateHydrate = start;
      extendHydrateForTyping = () => {
        if (started) return;
        if (paintedAt === null) {
          paintedAt = nowMs();
        }
        schedule(BOOT_HYDRATE_TYPING_DEBOUNCE_MS);
      };
      updateCompositionState = (composing) => {
        if (started) return;
        isComposing = composing;
        if (composing) {
          compositionStartedAt ??= nowMs();
          if (paintedAt === null) {
            paintedAt = nowMs();
          }
          schedule(BOOT_HYDRATE_COMPOSITION_MAX_WAIT_MS);
          return;
        }
        compositionStartedAt = null;
        schedule(BOOT_HYDRATE_TYPING_DEBOUNCE_MS);
      };
      if (typeof window.requestAnimationFrame === "function") {
        frameA = window.requestAnimationFrame(() => {
          frameA = null;
          frameB = window.requestAnimationFrame(() => {
            frameB = null;
            paintedAt = nowMs();
            schedule(BOOT_HYDRATE_IDLE_MS);
          });
        });
      } else {
        timer = window.setTimeout(start, 0);
      }
    })
  : loadMain();
