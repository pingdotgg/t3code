import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const MinecraftModLoader = Schema.Literals(["fabric", "forge", "neoforge"]);
export type MinecraftModLoader = typeof MinecraftModLoader.Type;

const MINECRAFT_MOD_LOADER_LABELS: Record<MinecraftModLoader, string> = {
  fabric: "Fabric",
  forge: "Forge",
  neoforge: "NeoForge",
};

export const InstalledMinecraftMod = Schema.Struct({
  fileName: TrimmedNonEmptyString,
  name: Schema.String,
  version: Schema.NullOr(Schema.String),
});
export type InstalledMinecraftMod = typeof InstalledMinecraftMod.Type;

/** One place Lunar Client loads mods from: a profile, a loader, and a Minecraft version. */
export const MinecraftModFolder = Schema.Struct({
  /** Path below Lunar's profiles folder, with `/` separators. */
  id: TrimmedNonEmptyString,
  profile: Schema.String,
  loader: MinecraftModLoader,
  minecraftVersion: Schema.String,
  mods: Schema.Array(InstalledMinecraftMod),
});
export type MinecraftModFolder = typeof MinecraftModFolder.Type;

export const minecraftModFolderLabel = (
  folder: Pick<MinecraftModFolder, "loader" | "minecraftVersion">,
) => `${MINECRAFT_MOD_LOADER_LABELS[folder.loader]} ${folder.minecraftVersion}`;

export const MinecraftModsListResult = Schema.Struct({
  lunarInstalled: Schema.Boolean,
  folders: Schema.Array(MinecraftModFolder),
});
export type MinecraftModsListResult = typeof MinecraftModsListResult.Type;

/** A link, a mod's Modrinth name, or a path on the environment's machine. */
export const MinecraftModSource = TrimmedNonEmptyString.check(Schema.isMaxLength(4096));

export const MinecraftModInstallInput = Schema.Struct({
  mod: Schema.Union([
    Schema.Struct({ source: MinecraftModSource }),
    Schema.Struct({ attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)) }),
  ]),
  /** Omit to install into every Lunar folder the mod supports. */
  folderId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type MinecraftModInstallInput = typeof MinecraftModInstallInput.Type;

export const MinecraftModInstallResult = Schema.Struct({
  installed: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      version: Schema.NullOr(Schema.String),
      profile: Schema.String,
      loader: MinecraftModLoader,
      minecraftVersion: Schema.String,
    }),
  ),
  /** Ids of other mods it says it needs that T3 Code did not find in Lunar. */
  mayAlsoNeed: Schema.Array(Schema.String),
});
export type MinecraftModInstallResult = typeof MinecraftModInstallResult.Type;

export const MinecraftModRemoveInput = Schema.Struct({
  folderId: TrimmedNonEmptyString,
  fileName: TrimmedNonEmptyString,
});
export type MinecraftModRemoveInput = typeof MinecraftModRemoveInput.Type;

const list = (values: ReadonlyArray<string>) => values.join(", ");

export class MinecraftModsError extends Schema.TaggedError<MinecraftModsError>()(
  "MinecraftModsError",
  {
    reason: Schema.Literals([
      "lunar-missing",
      "lunar-not-set-up",
      "unsupported-source",
      "curseforge",
      "not-found",
      "not-a-mod",
      "no-matching-version",
      "choose-folder",
      "download-failed",
      "too-large",
      "in-use",
      "folder-missing",
      "io",
    ]),
    /** What Lunar is set up for, such as "Fabric 26.4.1". */
    available: Schema.optionalKey(Schema.Array(Schema.String)),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "lunar-missing":
        return "Lunar Client was not found on this machine. Install it, open it once, then try again.";
      case "lunar-not-set-up":
        return "Lunar has no modded version yet. In Lunar, choose a Minecraft version with Fabric, launch it once, then try again.";
      case "unsupported-source":
        return "Use a Modrinth or GitHub link, a direct https link to a .jar, a mod's Modrinth name, or a .jar file.";
      case "curseforge":
        return "CurseForge does not allow automatic downloads. Download the .jar there, then choose the file here.";
      case "not-found":
        return "No mod was found there. Check the link, name, or path.";
      case "not-a-mod":
        return "That file is not a Fabric, Forge, or NeoForge mod.";
      case "no-matching-version":
        return `This mod has no version for what Lunar is set up to play: ${list(this.available ?? [])}. To add another Minecraft version, launch it once in Lunar.`;
      case "choose-folder":
        return `This mod does not say which Minecraft version it needs. Choose where to install it: ${list(this.available ?? [])}.`;
      case "download-failed":
        return "The mod could not be downloaded. Check the link and the connection, then try again.";
      case "too-large":
        return "That file is too large to be a mod.";
      case "in-use":
        return "Minecraft is using its mods. Close the game, then try again.";
      case "folder-missing":
        return "Lunar no longer has that mod or folder. Refresh the list.";
      case "io":
        return "T3 Code could not read or change Lunar's mods folder.";
    }
  }
}
