import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { resolveShortcutCommand, type ShortcutMatchContext } from "../keybindings";
import { isEditableFocused } from "../lib/editableFocus";
import { isPreviewFocused } from "../lib/previewFocus";
import { isTerminalFocused } from "../lib/terminalFocus";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryServerKeybindingsAtom } from "../state/server";

/** Return `false` to let the next scope handle the event. */
export type CommandHandler = (event: KeyboardEvent) => boolean | void;

export type CommandHandlers = Partial<Record<KeybindingCommand, CommandHandler>>;

export interface CommandScopeOptions {
  /** Read at event time; a scope whose guard fails is skipped. */
  readonly when?: (event: KeyboardEvent) => boolean;
  /** When-clause context the dispatcher cannot know (terminalOpen, previewOpen), read at event time. */
  readonly context?: () => Partial<ShortcutMatchContext>;
  readonly keybindings?: () => ResolvedKeybindingsConfig;
  /** For shortcuts that are not keybinding commands (Escape, "/"); runs before command lookup. */
  readonly onKeyDown?: CommandHandler;
  /**
   * Run in the capture phase, ahead of focused widgets that consume the key
   * themselves (the terminal encodes Ctrl+Shift+T and stops propagation).
   */
  readonly capture?: boolean;
  /**
   * Hear every bubbling keydown after the scopes ran, with whether one of them
   * (or the page) consumed it. Observers never consume. For listeners that react to keys other
   * scopes may also handle, such as scroll keys.
   */
  readonly observe?: (event: KeyboardEvent, consumed: boolean) => void;
}

interface CommandScope {
  readonly commands: CommandHandlers;
  readonly options: CommandScopeOptions;
}

// Within each list the newest scope wins.
const globalScopes: CommandScope[] = [];
const captureScopes: CommandScope[] = [];
const observerScopes: CommandScope[] = [];
let prefixArmed = false;

function readFocusContext(event: KeyboardEvent): Partial<ShortcutMatchContext> {
  return {
    terminalFocus: isTerminalFocused(),
    previewFocus: isPreviewFocused(),
    editableFocus: isEditableFocused(event.target),
    modelPickerOpen: isModelPickerOpen(),
  };
}

export function isInsideConfirmation(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[role="alertdialog"]') !== null;
}

<<<<<<< HEAD
function scopeCommand(
  scope: CommandScope,
  event: KeyboardEvent,
  extraContext?: Partial<ShortcutMatchContext>,
) {
  const { options } = scope;
  return resolveShortcutCommand(
=======
function isInsideKeybindingCapture(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("[data-keybinding-capture]") !== null;
}

function scopeCommandHandler(scope: CommandScope, event: KeyboardEvent) {
  const { commands, options } = scope;
  const command = resolveShortcutCommand(
>>>>>>> 163c174803
    event,
    options.keybindings?.() ?? appAtomRegistry.get(primaryServerKeybindingsAtom),
    { context: { ...readFocusContext(event), ...options.context?.(), ...extraContext } },
  );
}

function scopeCommandHandler(scope: CommandScope, event: KeyboardEvent) {
  const command = scopeCommand(scope, event);
  return command === null ? undefined : scope.commands[command];
}

function runScope(scope: CommandScope, event: KeyboardEvent): boolean {
  const { options } = scope;
  if (options.when && !options.when(event)) return false;
  if (options.onKeyDown && options.onKeyDown(event) !== false) return true;
  const handler = scopeCommandHandler(scope, event);
  if (handler === undefined) return false;
  if (isInsideConfirmation(event.target)) {
    event.preventDefault();
    return true;
  }
  return handler(event) !== false;
}

/**
 * Whether a bubble-phase command is bound to this keydown, for widgets that would otherwise
 * consume it. Capture scopes have already run (and declined) by the time a widget sees it.
 */
export function hasCommandForKeyDown(event: KeyboardEvent): boolean {
  return globalScopes.some(
    (scope) =>
      (!scope.options.when || scope.options.when(event)) &&
      scopeCommandHandler(scope, event) !== undefined,
  );
}

function runScopes(scopes: readonly CommandScope[], event: KeyboardEvent): boolean {
  for (let index = scopes.length - 1; index >= 0; index -= 1) {
    if (event.defaultPrevented) return true;
    const scope = scopes[index];
    if (scope && runScope(scope, event)) return true;
  }
  return false;
}

// stopPropagation alone leaves other window listeners (ChatView's terminal shortcuts, the stash
// menu) running; this listener is registered first, so it can cut them off.
function claim(event: KeyboardEvent) {
  event.preventDefault();
  event.stopImmediatePropagation();
}

function handlePrefixKeyDown(event: KeyboardEvent): boolean {
  if (
    event.isComposing ||
    (event.target instanceof Element && event.target.closest("[data-keybinding-capture]"))
  ) {
    prefixArmed = false;
    return false;
  }

  const keybindings = appAtomRegistry.get(primaryServerKeybindingsAtom);
  const context = readFocusContext(event);
  const command = resolveShortcutCommand(event, keybindings, { context });
  if (!prefixArmed) {
    if (command !== "prefix.start" || event.repeat) return false;
    prefixArmed = true;
    claim(event);
    return true;
  }

  if (["Control", "Shift", "Alt", "Meta"].includes(event.key)) return false;
  if (command === "prefix.start") {
    if (!event.repeat) {
      prefixArmed = false;
      return false;
    }
    claim(event);
    return true;
  }

  prefixArmed = false;
  claim(event);
  if (event.key === "Escape") return true;

  let bound =
    resolveShortcutCommand(event, keybindings, {
      context: { ...context, prefixActive: true },
    }) !== null;
  for (const scopes of [captureScopes, globalScopes]) {
    for (let index = scopes.length - 1; index >= 0; index -= 1) {
      const scope = scopes[index];
      if (!scope || (scope.options.when && !scope.options.when(event))) continue;
      const action = scopeCommand(scope, event, { prefixActive: true });
      if (action === null) continue;
      bound = true;
      const handler = scope.commands[action];
      if (handler !== undefined && handler(event) !== false) return true;
    }
  }
  if (bound) {
    toastManager.add(
      stackedThreadToast({ type: "info", title: "That shortcut can't follow the prefix" }),
    );
  }
  return true;
}

function dispatchCaptureKeyDown(event: KeyboardEvent): void {
<<<<<<< HEAD
  if (handlePrefixKeyDown(event)) return;
=======
  if (isInsideKeybindingCapture(event.target)) return;
>>>>>>> 163c174803
  runScopes(captureScopes, event);
}

function dispatchKeyDown(event: KeyboardEvent): void {
  const consumed = runScopes(globalScopes, event) || event.defaultPrevented;
  for (const scope of observerScopes.slice()) scope.options.observe?.(event, consumed);
}

let keydownInstalled = false;
function ensureKeydownListener() {
  if (keydownInstalled || typeof window === "undefined") return;
  keydownInstalled = true;
  window.addEventListener("keydown", dispatchCaptureKeyDown, true);
  window.addEventListener("keydown", dispatchKeyDown);
  window.addEventListener("blur", () => {
    prefixArmed = false;
  });
}

function pushScope(list: CommandScope[], scope: CommandScope): () => void {
  ensureKeydownListener();
  list.push(scope);
  return () => {
    const index = list.lastIndexOf(scope);
    if (index !== -1) list.splice(index, 1);
  };
}

/** App-global commands, registered once at module level or bootstrap. */
export function registerCommands(
  commands: CommandHandlers,
  options: CommandScopeOptions = {},
): () => void {
  const scopes = options.observe ? observerScopes : options.capture ? captureScopes : globalScopes;
  return pushScope(scopes, { commands, options });
}

type MenuActionHandler = () => void;
const menuActionHandlers = new Map<string, MenuActionHandler[]>();
let menuActionInstalled = false;

export function dispatchMenuAction(action: string): void {
  const handlers = menuActionHandlers.get(action);
  handlers?.at(-1)?.();
}

function ensureMenuActionListener() {
  if (menuActionInstalled || typeof window === "undefined") return;
  const bridge = window.desktopBridge;
  if (typeof bridge?.onMenuAction !== "function") return;
  menuActionInstalled = true;
  bridge.onMenuAction(dispatchMenuAction);
}

/** Desktop menu actions; the newest handler for an action wins. */
export function registerMenuAction(action: string, handler: MenuActionHandler): () => void {
  ensureMenuActionListener();
  const handlers = menuActionHandlers.get(action) ?? [];
  handlers.push(handler);
  menuActionHandlers.set(action, handlers);
  return () => {
    const index = handlers.lastIndexOf(handler);
    if (index !== -1) handlers.splice(index, 1);
  };
}
