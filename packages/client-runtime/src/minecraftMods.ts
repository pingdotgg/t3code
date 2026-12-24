import {
  type MinecraftModFolder,
  minecraftModFolderLabel,
  type MinecraftModInstallResult,
  MinecraftModsError,
  type MinecraftModsListResult,
} from "@t3tools/contracts";

const unique = (values: ReadonlyArray<string>) => [...new Set(values)];

const joinWords = (words: ReadonlyArray<string>) =>
  words.length < 3
    ? words.join(" and ")
    : `${words.slice(0, -1).join(", ")}, and ${words[words.length - 1]!}`;

export function describeMinecraftModInstall({ installed, mayAlsoNeed }: MinecraftModInstallResult) {
  const names = joinWords(unique(installed.map((mod) => mod.name)));
  const versions = joinWords(unique(installed.map(minecraftModFolderLabel)));
  const needs =
    mayAlsoNeed.length === 0 ? "" : ` It may also need: ${unique(mayAlsoNeed).join(", ")}.`;
  return `Installed ${names} for ${versions}. Restart Minecraft if it is open.${needs}`;
}

/** Profiles can hold the same Minecraft version, so a choice needs both. */
export const minecraftModFolderChoice = (folder: MinecraftModFolder) =>
  `${minecraftModFolderLabel(folder)} · ${folder.profile}`;

/** What stops installs on this machine, or null when it is ready or still loading. */
export function minecraftModsBlocker(input: {
  readonly machine: string;
  readonly connected: boolean;
  /** Null until the machine reports what it supports. */
  readonly supported: boolean | null;
  readonly mods: MinecraftModsListResult | null;
}): string | null {
  if (!input.connected) return `Reconnect ${input.machine} to manage its mods.`;
  if (input.supported === false) return `Update T3 Code on ${input.machine} to install mods there.`;
  if (input.mods === null) return null;
  if (!input.mods.lunarInstalled)
    return new MinecraftModsError({ reason: "lunar-missing" }).message;
  return input.mods.folders.length === 0
    ? new MinecraftModsError({ reason: "lunar-not-set-up" }).message
    : null;
}
