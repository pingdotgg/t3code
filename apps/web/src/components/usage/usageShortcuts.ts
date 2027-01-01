// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT.
import { msg } from "gt-react";
import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { UsageChartMetric } from "./UsageProviderChart";
import { isMacPlatform } from "../../lib/utils";
import { resolveShortcutCommand, type ShortcutEventLike } from "../../keybindings";
import { OPEN_MODAL_DIALOG_SELECTOR } from "../../lib/openModal";

export type UsageMetric = UsageChartMetric | "limits";
export const METRIC_OPTIONS = [
  { value: "cost", label: msg("Cost"), command: "usage.cost" },
  { value: "tokens", label: msg("Tokens"), command: "usage.tokens" },
  { value: "limits", label: msg("Limits"), command: "usage.limits" },
] as const satisfies readonly { value: UsageMetric; label: string; command: KeybindingCommand }[];

export const WINDOW_OPTIONS = [
  { days: 1, label: msg("Past 24h"), command: "usage.period.day", digit: "1" },
  { days: 7, label: msg("7 days"), command: "usage.period.week", digit: "2" },
  { days: 30, label: msg("30 days"), command: "usage.period.month", digit: "3" },
  { days: 90, label: msg("90 days"), command: "usage.period.quarter", digit: "4" },
] as const;

// Popovers are left out: the page's open on hover and leave the page usable.
const OPEN_OVERLAY_SELECTOR = [
  OPEN_MODAL_DIALOG_SELECTOR,
  '[data-slot="menu-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="select-popup"]:is([data-open],[data-ending-style])',
  '[data-context-menu="true"]',
].join(",");

/** Whether an overlay is open above the Usage modal. Focus can be on the body then. */
function isUsageCovered() {
  const usageModal = document.querySelector("[data-app-modal]");
  // Layers of the page behind the modal come before it in the document.
  return Array.from(document.querySelectorAll(OPEN_OVERLAY_SELECTOR)).some(
    (overlay) =>
      usageModal === null ||
      (usageModal.compareDocumentPosition(overlay) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
  );
}

/** Dialogs, menus and popovers that sit over the page and take their own keys. */
const OVERLAY_SELECTOR =
  '[role="dialog"]:not([data-app-modal]), [aria-modal="true"]:not([data-app-modal]), [data-slot$="popup"]:not([data-app-modal])';

/** Whether a key pressed in this element belongs to it (typing, or a menu or dialog of its own). */
export function usageShortcutBlocked(target: EventTarget | null) {
  return (
    typeof HTMLElement !== "undefined" &&
    target instanceof HTMLElement &&
    (target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT" ||
      target.isContentEditable ||
      target.closest(OVERLAY_SELECTOR) !== null)
  );
}

/**
 * Whether a bare Escape should close the usage page, as its toggle shortcut does. An open
 * dialog, menu or popover takes the Escape first, wherever focus is, and so does a text field.
 */
export function usageEscapeCloses(event: KeyboardEvent, root: ParentNode = document) {
  return (
    event.key === "Escape" &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey &&
    !usageShortcutBlocked(event.target) &&
    root.querySelector(OVERLAY_SELECTOR) === null
  );
}

/**
 * The period for a bare 1-4, like the single-letter metric keys. The keybinding defaults pair the
 * periods with ⌘⇧1-4, but macOS keeps ⌘⇧3 and ⌘⇧4 for screenshots, so those never arrive. The key's
 * position counts, so layouts that type a symbol on the number row (AZERTY) work too.
 */
export function windowOptionForDigit(event: {
  readonly key: string;
  readonly code: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}) {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return undefined;
  return WINDOW_OPTIONS.find(
    (option) =>
      event.code === `Digit${option.digit}` ||
      event.code === `Numpad${option.digit}` ||
      event.key === option.digit,
  );
}

/**
 * The tab beside the current one for ⌘⇧← and ⌘⇧→ (Ctrl+Shift elsewhere), wrapping around. The model
 * picker steps through its providers with the same keys and ↑↓; ⌘⇧[ and ⌘⇧] belong to the sidebar's
 * threads. Handled here because the server owns the list of bindable commands.
 */
export function steppedMetric(
  event: Pick<ShortcutEventLike, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  metric: UsageMetric,
  platform = navigator.platform,
): UsageMetric | undefined {
  const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
  const mac = isMacPlatform(platform);
  if (
    step === 0 ||
    !event.shiftKey ||
    event.altKey ||
    event.metaKey !== mac ||
    event.ctrlKey === mac
  )
    return undefined;
  const index = METRIC_OPTIONS.findIndex((option) => option.value === metric);
  return METRIC_OPTIONS.at((index + step) % METRIC_OPTIONS.length)?.value;
}

export function resolveUsageShortcut(
  event: ShortcutEventLike & { target: EventTarget | null },
  keybindings: ResolvedKeybindingsConfig,
) {
  if (usageShortcutBlocked(event.target)) return null;

  const command = resolveShortcutCommand(event, keybindings, {
    context: { usagePageOpen: true },
  });
  return command !== null && isUsageCovered() ? null : command;
}
