import {
  collectEnvironmentBots,
  type EnvironmentBot,
  type EnvironmentBotFolder,
} from "@t3tools/client-runtime/state/bots";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";

import { environmentServerConfigsAtom } from "./server";

const EMPTY_BOTS: readonly EnvironmentBot[] = [];
const EMPTY_FOLDERS: readonly EnvironmentBotFolder[] = [];

const environmentBotTreeAtom = Atom.make((get) => {
  const bots: EnvironmentBot[] = [];
  const folders: EnvironmentBotFolder[] = [];
  for (const [environmentId, config] of get(environmentServerConfigsAtom)) {
    const collected = collectEnvironmentBots(environmentId, config.settings);
    bots.push(...collected.bots);
    folders.push(...collected.folders);
  }
  return {
    bots: bots.length === 0 ? EMPTY_BOTS : bots,
    folders: folders.length === 0 ? EMPTY_FOLDERS : folders,
  };
});

export function useEnvironmentBots(): readonly EnvironmentBot[] {
  return useAtomValue(environmentBotTreeAtom).bots;
}

export function useEnvironmentBotFolders(): readonly EnvironmentBotFolder[] {
  return useAtomValue(environmentBotTreeAtom).folders;
}
