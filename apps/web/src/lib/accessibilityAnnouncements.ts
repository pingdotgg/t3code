import { msg } from "gt-react";

import type { AppSection } from "../components/sidebar/mainAppLocation";
import { m } from "../i18n/messages";

let latestMessage = "";
let firstWritePending = false;

/** Alternating atomic live regions allow repeated user actions to be announced, as in VS Code aria.ts. */
function announcePolite(message: string) {
  if (typeof document === "undefined") return;
  latestMessage = message;
  if (firstWritePending) return;
  let container = document.getElementById("workspace-visibility-alerts");
  const created = !container;
  if (!container) {
    container = document.createElement("div");
    container.id = "workspace-visibility-alerts";
    container.className = "sr-only";
    for (let index = 0; index < 2; index++) {
      const alert = document.createElement("div");
      alert.setAttribute("aria-live", "polite");
      alert.setAttribute("aria-atomic", "true");
      container.append(alert);
    }
    document.body.append(container);
  }
  const [first, second] = Array.from(container.children);
  const write = () => {
    firstWritePending = false;
    const next = first!.textContent ? second! : first!;
    first!.textContent = "";
    second!.textContent = "";
    next.textContent = latestMessage;
  };
  // Screen readers ignore text written in the same task that inserts its live region.
  // Toggles during that delay only update the state the pending write announces.
  if (created) {
    firstWritePending = true;
    setTimeout(write, 100);
  } else write();
}

export function announceSidebarVisibility(open: boolean) {
  announcePolite(open ? m(msg("Sidebar shown")) : m(msg("Sidebar hidden")));
}

const SIDEBAR_MODE_ANNOUNCEMENTS = {
  code: msg("Sidebar showing Code"),
  messaging: msg("Sidebar showing Messaging"),
  bots: msg("Sidebar showing Bots"),
  extension: msg("Sidebar showing the extension"),
} as const satisfies Record<AppSection, string>;

export function announceSidebarMode(mode: AppSection) {
  announcePolite(m(SIDEBAR_MODE_ANNOUNCEMENTS[mode]));
}

export function announceSplitPaneOpened(title: string, paneNumber: number, totalPanes: number) {
  announcePolite(m(msg`Opened ${{ title }} in pane ${{ paneNumber }} of ${{ totalPanes }}`));
}

export function announceSplitPaneFocused(paneNumber: number, title: string) {
  announcePolite(m(msg`Focused pane ${{ paneNumber }}: ${{ title }}`));
}

export function announceSplitPaneMaximized(paneNumber: number, hiddenCount: number) {
  announcePolite(m(msg`Maximized pane ${{ paneNumber }}; ${{ hiddenCount }} other panes hidden`));
}

export function announceSplitPaneRestored(totalPanes: number) {
  announcePolite(m(msg`Restored ${{ totalPanes }} split panes`));
}

export function announceSplitPaneClosed(paneNumber: number, nextTitle: string) {
  announcePolite(m(msg`Closed pane ${{ paneNumber }}; focus moved to ${{ nextTitle }}`));
}

export function announceSplitPaneMoved(title: string, paneNumber: number, totalPanes: number) {
  announcePolite(m(msg`Moved ${{ title }} to pane ${{ paneNumber }} of ${{ totalPanes }}`));
}

export function announceSplitPanesSwapped(sourceTitle: string, targetTitle: string) {
  announcePolite(m(msg`Swapped ${{ sourceTitle }} and ${{ targetTitle }}`));
}

export function announceSplitPaneReplaced(title: string, paneNumber: number) {
  announcePolite(m(msg`Opened ${{ title }} in pane ${{ paneNumber }}`));
}

export function announceSplitPanesBalanced() {
  announcePolite(m(msg("Balanced split pane sizes")));
}

export function announceSplitOtherPanesClosed(closedCount: number, keptTitle: string) {
  announcePolite(m(msg`Closed ${{ closedCount }} other panes; keeping ${{ keptTitle }}`));
}

export function announceSplitPaneCapReached() {
  announcePolite(m(msg("Maximum 4 split panes open; drop in center to replace a pane")));
}
