import type { BotId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { createBotEnvironmentAtoms } from "@t3tools/client-runtime/state/bots";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";

export const botEnvironment = createBotEnvironmentAtoms(connectionAtomRuntime);

export const primaryBotsAtom = Atom.make((get) => {
  const environmentId = get(primaryEnvironmentIdAtom);
  return environmentId ? get(botEnvironment.list({ environmentId, input: {} })) : null;
});

type DialogView = "manage" | "activity" | "conversation" | "new";
export const botDialog = Atom.make<{
  view: DialogView;
  botId: BotId | undefined;
  templateId: string | undefined;
} | null>(null).pipe(Atom.keepAlive, Atom.withLabel("bots:dialog"));

export function openBotDialog(view: DialogView, options?: { botId?: BotId; templateId?: string }) {
  appAtomRegistry.set(botDialog, { view, botId: options?.botId, templateId: options?.templateId });
}

export const closeBotDialog = () => appAtomRegistry.set(botDialog, null);
