import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { useEffect, useEffectEvent } from "react";

import { useOwnerWindow } from "../lib/ownerWindow";
import type { ShortcutMatchContext } from "../keybindings";
import { registerCommands, type CommandHandlers } from "../shortcuts/dispatcher";
import { useLayoutPaneFocusedRef, useLayoutPaneOwnsThreadRef } from "./layoutPaneContext";

export interface PaneCommandOptions {
  readonly enabled?: boolean;
  readonly capture?: boolean;
  readonly thread?: boolean;
  readonly keybindings?: ResolvedKeybindingsConfig;
  readonly context?: () => Partial<ShortcutMatchContext>;
}

export function usePaneCommands(commands: CommandHandlers, options: PaneCommandOptions = {}): void {
  const view = useOwnerWindow();
  const focusedRef = useLayoutPaneFocusedRef();
  const ownsThreadRef = useLayoutPaneOwnsThreadRef();
  const ownsRef = options.thread === true ? ownsThreadRef : focusedRef;
  const runCommand = useEffectEvent((command: KeybindingCommand, event: KeyboardEvent) => {
    const handler = commands[command];
    return handler === undefined ? false : handler(event);
  });
  const readContext = useEffectEvent(() => options.context?.() ?? {});
  const readKeybindings = useEffectEvent(() => options.keybindings ?? []);
  const readEnabled = useEffectEvent(() => options.enabled !== false);
  const names = (Object.keys(commands) as KeybindingCommand[])
    .filter((name) => commands[name] !== undefined)
    .toSorted()
    .join(" ");
  const enabled = options.enabled !== false;
  const capture = options.capture === true;
  const hasKeybindings = options.keybindings !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the pane's scope with the window keyboard dispatcher while mounted
  useEffect(() => {
    if (!enabled) return;
    const handlers: CommandHandlers = {};
    for (const name of names.split(" ")) {
      if (name === "") continue;
      const command = name as KeybindingCommand;
      handlers[command] = (event) => runCommand(command, event);
    }
    return registerCommands(handlers, {
      capture,
      view,
      when: () => readEnabled() && ownsRef.current,
      context: () => readContext(),
      ...(hasKeybindings ? { keybindings: () => readKeybindings() } : {}),
    });
  }, [capture, enabled, hasKeybindings, names, ownsRef, view]);
}
