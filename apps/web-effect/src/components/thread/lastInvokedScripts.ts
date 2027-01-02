import {
  SCRIPT_RUN_COMMAND_PATTERN,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts/keybindings";
import * as Schema from "effect/Schema";
import * as UiAtom from "effect/ui/UiAtom";

import { storedAtom } from "../../lib/storage.ts";

const LastInvokedScripts = Schema.Record(Schema.String, Schema.String);

/**
 * apps/web's lastInvokedScriptByProjectId, under its key and shape: the script each project ran
 * last, which leads the details card's scripts row.
 */
export const StoredLastInvokedScripts = UiAtom.share(
  storedAtom("t3code:last-invoked-script-by-project", LastInvokedScripts, () => ({})),
  { name: "StoredLastInvokedScripts", schema: LastInvokedScripts },
);

const isScriptRunCommand = Schema.is(SCRIPT_RUN_COMMAND_PATTERN);

/** apps/web's projectScriptIdFromCommand: the script a `script.<id>.run` shortcut runs. */
export const projectScriptIdFromCommand = (command: string): string | null =>
  isScriptRunCommand(command) ? command.slice("script.".length, -".run".length) : null;

const scriptBindings = new WeakMap<ResolvedKeybindingsConfig, ResolvedKeybindingsConfig>();

/** The keymap's script shortcuts, which a thread's page runs as apps/web's chat route does. */
export const scriptBindingsOf = (
  keybindings: ResolvedKeybindingsConfig,
): ResolvedKeybindingsConfig => {
  const known = scriptBindings.get(keybindings);
  if (known !== undefined) return known;
  const scripts = keybindings.filter((rule) => isScriptRunCommand(rule.command));
  scriptBindings.set(keybindings, scripts);
  return scripts;
};
