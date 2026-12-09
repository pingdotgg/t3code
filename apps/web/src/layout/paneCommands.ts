import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { useEffect, useEffectEvent } from "react";

import type { ShortcutMatchContext } from "../keybindings";
import {
  registerCommands,
  type CommandHandler,
  type CommandHandlers,
} from "../shortcuts/dispatcher";
import { useLayoutPaneFocusedRef, useLayoutPaneOwnsThreadRef } from "./layoutPaneContext";

export interface PaneCommandOptions {
  readonly enabled?: boolean;
  readonly capture?: boolean;
  readonly thread?: boolean;
  readonly keybindings?: ResolvedKeybindingsConfig;
  readonly context?: () => Partial<ShortcutMatchContext>;
  readonly onKeyDown?: CommandHandler;
}

export function usePaneCommands(commands: CommandHandlers, options: PaneCommandOptions = {}): void {
  const focusedRef = useLayoutPaneFocusedRef();
  const ownsThreadRef = useLayoutPaneOwnsThreadRef();
  const ownsRef = options.thread === true ? ownsThreadRef : focusedRef;
  const runCommand = useEffectEvent((command: KeybindingCommand, event: KeyboardEvent) =>
    commands[command]?.(event),
  );
  const runKeyDown = useEffectEvent((event: KeyboardEvent) => options.onKeyDown?.(event));
  const readContext = useEffectEvent(() => options.context?.() ?? {});
  const readKeybindings = useEffectEvent(() => options.keybindings ?? []);
  const names = (Object.keys(commands) as KeybindingCommand[])
    .filter((name) => commands[name] !== undefined)
    .toSorted()
    .join(" ");
  const enabled = options.enabled !== false;
  const capture = options.capture === true;
  const hasKeyDown = options.onKeyDown !== undefined;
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
      when: () => ownsRef.current,
      context: () => readContext(),
      ...(hasKeybindings ? { keybindings: () => readKeybindings() } : {}),
      ...(hasKeyDown ? { onKeyDown: (event: KeyboardEvent) => runKeyDown(event) } : {}),
    });
  }, [capture, enabled, hasKeyDown, hasKeybindings, names, ownsRef]);
}
