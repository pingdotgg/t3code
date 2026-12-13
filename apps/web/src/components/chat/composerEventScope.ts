import { useComposerHandleContext } from "../../composerHandleContext";
import { useMediaQuery } from "../../hooks/useMediaQuery";

const COMPOSER_FLOATING_LAYER_SELECTOR = [
  '[data-composer-drawer-layer="true"]',
  '[data-chat-composer-floating-layer="true"]',
].join(",");

export const composerFloatingLayerProps = {
  "data-chat-composer-floating-layer": "true",
} as const;

export function useComposerMenuProps() {
  const composerRef = useComposerHandleContext();
  const isCoarsePointer = useMediaQuery({ pointer: "coarse" });

  return {
    ...composerFloatingLayerProps,
    // Focusing the editor on a touch device opens the on-screen keyboard, so the menu keeps its own focus return.
    finalFocus:
      composerRef && !isCoarsePointer
        ? () => {
            const activeElement = document.activeElement;
            if (activeElement !== document.body && !isInsideComposerFloatingLayer(activeElement)) {
              return false;
            }
            composerRef.current?.focusAtEnd();
            return false;
          }
        : undefined,
  };
}

export function isInsideComposerFloatingLayer(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(COMPOSER_FLOATING_LAYER_SELECTOR) !== null;
}

export function isInsideCollapsedComposerControls(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('[data-chat-composer-collapsed-controls="true"]') !== null
  );
}

export function isInsideRestingComposerControlScope(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    (target.closest('[data-chat-composer-resting-controls="true"]') !== null ||
      target.closest('[data-chat-composer-resting-images="true"]') !== null ||
      target.closest("[data-composer-context-control]") !== null ||
      isInsideComposerFloatingLayer(target))
  );
}

/**
 * composer.mode marks the trigger it opens; the menu's onOpenChangeComplete then moves focus
 * to the checked permission in that menu's own popup, after the menu placed its own focus.
 */
export function markOpenToPermissions(trigger: HTMLElement): void {
  trigger.dataset.openToPermissions = "true";
}

export function focusRequestedPermission(open: boolean, trigger: HTMLElement | null): void {
  if (!trigger?.dataset.openToPermissions) return;
  delete trigger.dataset.openToPermissions;
  if (open) focusCheckedOption(trigger);
}

export function markOpenToEffort(trigger: HTMLElement): void {
  trigger.dataset.openToEffort = "true";
}

export function focusRequestedEffort(open: boolean, trigger: HTMLElement | null): void {
  if (!trigger?.dataset.openToEffort) return;
  delete trigger.dataset.openToEffort;
  if (open) focusCheckedOption(trigger);
}

function focusCheckedOption(trigger: HTMLElement): void {
  const popupId = trigger.getAttribute("aria-controls");
  if (!popupId) return;
  trigger.ownerDocument
    .getElementById(popupId)
    ?.querySelector<HTMLElement>('[aria-checked="true"]:not([aria-disabled="true"])')
    ?.focus({ preventScroll: true });
}
