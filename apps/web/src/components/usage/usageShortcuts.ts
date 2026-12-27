import { msg } from "gt-react";
import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { UsageChartMetric } from "./UsageProviderChart";
import { isMacPlatform } from "../../lib/utils";
import { resolveShortcutCommand, type ShortcutEventLike } from "../../keybindings";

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

/** Dialogs, menus and popovers that sit over the page and take their own keys. */
const OVERLAY_SELECTOR = '[role="dialog"], [aria-modal="true"], [data-slot$="popup"]';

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
 * dialog, menu or popover takes the Escape first, wherever focus is, and so does a text field,
 * and a focused chart lets go of the point it keeps.
 */
export function usageEscapeCloses(event: KeyboardEvent, root: ParentNode = document) {
  return (
    event.key === "Escape" &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey &&
    !usageShortcutBlocked(event.target) &&
    !(
      typeof HTMLElement !== "undefined" &&
      event.target instanceof HTMLElement &&
      event.target.hasAttribute("data-chart-kept")
    ) &&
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

  return resolveShortcutCommand(event, keybindings, {
    context: { usagePageOpen: true },
  });
}
