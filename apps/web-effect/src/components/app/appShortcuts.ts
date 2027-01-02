import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type * as Html from "effect/ui/html/Html";
import type * as HtmlSubscription from "effect/ui/html/HtmlSubscription";

import {
  APP_SHORTCUT_COMMANDS,
  resolveHandledCommand,
  resolveShortcutCommand,
} from "../../lib/keybindings.ts";
import { isShortcutBlockedByOpenLayer } from "../composer/promptEditor/typeToFocus.ts";
import { projectScriptIdFromCommand, scriptBindingsOf } from "../thread/lastInvokedScripts.ts";
import { AppMessage } from "./appSchema.ts";
import type { AppState } from "./appShells.ts";
import { activeThreadOf, type PanelStores, rightPanelOpen, terminalOpenOf } from "./appState.ts";
import { currentFocusContext } from "./workspaceFocus.ts";

/**
 * The page's shortcut table: the commands App handles, by the page it shows. The sidebar's
 * thread commands are the sidebar's own; everything else keeps its browser default.
 */
const APP_COMMANDS = [...APP_SHORTCUT_COMMANDS];

const WORKSPACE_FOCUS: ReadonlySet<string> = new Set([
  "workspace.focusNext",
  "workspace.focusPrevious",
]);
const HISTORY: ReadonlySet<string> = new Set(["navigation.back", "navigation.forward"]);

const ALL = new Set(APP_COMMANDS);
const WITHOUT_FIND = new Set(APP_COMMANDS.filter((command) => command !== "chat.find"));
// Workflows shows its run in place, with no right panel, so the toggle does nothing there.
const WORKFLOWS = new Set([...WITHOUT_FIND].filter((command) => command !== "rightPanel.toggle"));
// The pull request and issue lists' right panel holds the picked row; the page owns its toggle.
const LISTS = new Set([...ALL].filter((command) => command !== "rightPanel.toggle"));
// A draft keeps its terminal and right panel under its own thread, so it owns their toggles.
const DRAFTS = new Set(
  [...WITHOUT_FIND].filter(
    (command) => command !== "rightPanel.toggle" && command !== "terminal.toggle",
  ),
);

/**
 * Find belongs to a thread whose server searches threads (apps/web ChatView's threadFindEnabled)
 * or the PR and issue lists; elsewhere the browser's own find runs.
 */
const handledOn = (model: AppState): ReadonlySet<string> => {
  const thread = activeThreadOf(model);
  return thread !== null
    ? model.findEnvironments.has(thread.environmentId)
      ? ALL
      : WITHOUT_FIND
    : model.route._tag === "PullRequests" || model.route._tag === "Issues"
      ? LISTS
      : model.route._tag === "Workflows"
        ? WORKFLOWS
        : model.route._tag === "Draft" || model.route._tag === "NewThread"
          ? DRAFTS
          : WITHOUT_FIND;
};

type Press = HtmlSubscription.GlobalPayload<Html.KeyPayload>;

/**
 * The message a document key press sends in `phase`, resolved against the primary server's keymap
 * with the user's overrides: F6 moves between workspace areas, Escape leaves the pull requests
 * page when nothing on it took the key, and each page command App handles. A thread's page also
 * runs the script shortcuts of `scriptKeybindings`, its own machine's keymap.
 */
export function shortcutOf(
  model: AppState,
  keybindings: ResolvedKeybindingsConfig,
  press: Press,
  phase: "capture" | "bubble",
  stores: PanelStores,
  scriptKeybindings: ResolvedKeybindingsConfig = keybindings,
): AppMessage | undefined {
  if (press.composing) return undefined;
  const focus = currentFocusContext(model.focus);
  const options = {
    keybindings,
    context: {
      terminalFocus: focus.terminalFocus,
      previewFocus: focus.previewFocus,
      terminalOpen: terminalOpenOf(model, stores),
      usagePageOpen: model.route._tag === "Usage",
      // The Pull requests and Issues pages publish their own panel's.
      rightPanelOpen:
        model.route._tag === "PullRequests" || model.route._tag === "Issues"
          ? model.routeShortcuts["rightPanelOpen"] === true
          : rightPanelOpen(model, stores),
      previewOpen: model.routeShortcuts["previewOpen"] === true,
      draftThreadRoute: model.route._tag === "Draft" || model.route._tag === "NewThread",
    },
  };
  // Capture, as apps/web: the terminal stops its keys from bubbling, and F6 must still leave it.
  if (phase === "capture" && !focus.keybindingCapture) {
    const focus = resolveHandledCommand(press, WORKSPACE_FOCUS, options);
    if (focus !== null) {
      return AppMessage.PressedWorkspaceFocusKey({
        backward: focus === "workspace.focusPrevious",
      });
    }
  }
  if (press.defaultPrevented || press.repeat) return undefined;
  // apps/web's phone sidebar is a sheet, which Escape closes unless something inside took the key.
  if (phase === "bubble" && model.narrow === true && model.overlayOpen && press.key === "Escape") {
    return AppMessage.RequestedToggleSidebar();
  }
  // apps/web leaves only on a plain Escape, and never on one meant for an open dialog.
  if (
    phase === "bubble" &&
    model.route._tag === "PullRequests" &&
    press.key === "Escape" &&
    !press.shift &&
    !press.ctrl &&
    !press.alt &&
    !press.meta &&
    !press.modal
  ) {
    return AppMessage.PressedEscapeOnPullRequests();
  }
  if (phase === "capture" && focus.keybindingCapture) return undefined;
  const command = pageCommand(model, press, options, scriptKeybindings);
  return command === null ||
    HISTORY.has(command) !== (phase === "capture") ||
    isShortcutBlockedByOpenLayer(command)
    ? undefined
    : AppMessage.PressedShortcut({ command });
}

/**
 * apps/web's resolveChatShortcutCommand: an app shortcut on the keys wins, even one this page
 * leaves alone; a thread's page then runs its machine's script shortcut on them.
 */
function pageCommand(
  model: AppState,
  press: Press,
  options: Parameters<typeof resolveShortcutCommand>[1],
  scriptKeybindings: ResolvedKeybindingsConfig,
) {
  const appCommand = resolveShortcutCommand(press, options);
  if (appCommand !== null && projectScriptIdFromCommand(appCommand) === null) {
    return handledOn(model).has(appCommand) ? appCommand : null;
  }
  if (activeThreadOf(model) === null) return null;
  return resolveShortcutCommand(press, {
    ...options,
    keybindings: scriptBindingsOf(scriptKeybindings),
  });
}
