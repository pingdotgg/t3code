import { msg } from "gt-react";
import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { UsageChartMetric } from "./UsageProviderChart";
import { resolveShortcutCommand, type ShortcutEventLike } from "../../keybindings";
import { isElementOfAnyWindow } from "../../lib/ownerWindow";

export type UsageMetric = UsageChartMetric | "limits";
export const METRIC_OPTIONS = [
  { value: "cost", label: msg("Cost"), command: "usage.cost" },
  { value: "tokens", label: msg("Tokens"), command: "usage.tokens" },
  { value: "limits", label: msg("Limits"), command: "usage.limits" },
] as const satisfies readonly { value: UsageMetric; label: string; command: KeybindingCommand }[];

export const WINDOW_OPTIONS = [
  { days: 1, label: msg("Past 24h"), command: "usage.period.day" },
  { days: 7, label: msg("7 days"), command: "usage.period.week" },
  { days: 30, label: msg("30 days"), command: "usage.period.month" },
  { days: 90, label: msg("90 days"), command: "usage.period.quarter" },
] as const;

const OPEN_NESTED_OVERLAY_SELECTOR =
  '[aria-modal="true"]:not([data-app-modal]):not([data-slot]), [role="alertdialog"]:not([data-app-modal]):not([data-slot]), :is([data-slot="dialog-popup"],[data-slot="media-dialog-popup"],[data-slot="alert-dialog-popup"],[data-slot="command-dialog-popup"],[data-slot="menu-popup"],[data-slot="select-popup"],[data-slot="combobox-popup"],[data-slot="autocomplete-popup"]):not([data-app-modal]):is([data-open],[data-ending-style]), [data-context-menu="true"]';

export function resolveUsageShortcut(
  event: ShortcutEventLike & { target: EventTarget | null },
  keybindings: ResolvedKeybindingsConfig,
) {
  const doc = isElementOfAnyWindow(event.target) ? event.target.ownerDocument : globalThis.document;
  const target = isElementOfAnyWindow(event.target) ? event.target : (doc?.activeElement ?? null);
  if (
    target &&
    (target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT" ||
      ("isContentEditable" in target && Boolean(target.isContentEditable)) ||
      target.closest(
        '[role="dialog"]:not([data-app-modal]), [role="alertdialog"]:not([data-app-modal]), [aria-modal="true"]:not([data-app-modal]), [data-slot$="popup"]:not([data-app-modal]), [data-context-menu="true"]',
      ))
  ) {
    return null;
  }

  const command = resolveShortcutCommand(event, keybindings, {
    context: { usagePageOpen: true },
    matchCommand: (candidate) => candidate.startsWith("usage."),
  });
  if (!command?.startsWith("usage.")) return null;
  const appModal = doc?.querySelector("[data-app-modal]");
  for (const overlay of doc?.querySelectorAll(OPEN_NESTED_OVERLAY_SELECTOR) ?? []) {
    if (!appModal || appModal.compareDocumentPosition(overlay) & Node.DOCUMENT_POSITION_FOLLOWING)
      return null;
  }
  return command;
}
