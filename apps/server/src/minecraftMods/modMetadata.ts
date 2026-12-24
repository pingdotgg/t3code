import type { MinecraftModLoader } from "@t3tools/contracts";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** What one jar says about itself for one loader. A jar can carry several. */
export interface ModMetadata {
  readonly loader: MinecraftModLoader;
  readonly id: string;
  readonly name: string;
  readonly version: string | null;
  /** Null when the jar does not say which Minecraft versions it runs on. */
  readonly supportsMinecraft: ((version: string) => boolean) | null;
  readonly requires: ReadonlyArray<string>;
  /** Some of `requires` may ship inside this jar. */
  readonly bundlesMods: boolean;
}

export const MOD_METADATA_FILES = [
  "fabric.mod.json",
  "META-INF/neoforge.mods.toml",
  "META-INF/mods.toml",
  "mcmod.info",
] as const;
export type ModMetadataFile = (typeof MOD_METADATA_FILES)[number];

const VersionPredicate = Schema.Union([Schema.String, Schema.Array(Schema.String)]);
const decodeFabric = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.String,
      name: Schema.optionalKey(Schema.String),
      version: Schema.optionalKey(Schema.String),
      depends: Schema.optionalKey(Schema.Record(Schema.String, VersionPredicate)),
      jars: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    }),
  ),
);
const LegacyForgeMod = Schema.Struct({
  modid: Schema.String,
  name: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  mcversion: Schema.optionalKey(Schema.String),
});
const decodeLegacyForge = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Array(LegacyForgeMod),
      Schema.Struct({ modList: Schema.Array(LegacyForgeMod) }),
    ]),
  ),
);

/** Upper bound of `~1.2` (1.3) or `^1.2` (2). Its `-0` also excludes that version's snapshots. */
const nextVersion = (version: string, segment: 0 | 1) => {
  const parts = version.split(/[.-]/).map(Number);
  return segment === 0 ? `${(parts[0] ?? 0) + 1}-0` : `${parts[0] ?? 0}.${(parts[1] ?? 0) + 1}-0`;
};

const matchesFabricTerm = (version: string, term: string): boolean => {
  if (term === "*") return true;
  const [, operator = "", raw = ""] = /^(>=|<=|>|<|=|\^|~)?(.*)$/.exec(term) ?? [];
  const wildcard = /^(\d+)(?:\.(\d+))?\.[xX*]$/.exec(raw);
  if (wildcard) {
    const base = wildcard[2] === undefined ? wildcard[1]! : `${wildcard[1]}.${wildcard[2]}`;
    return matchesFabricTerm(version, `${wildcard[2] === undefined ? "^" : "~"}${base}`);
  }
  // Fabric writes "below any 1.22 build" as `<1.22-`.
  const target = raw.endsWith("-") ? `${raw}0` : raw;
  const compared = compareSemverVersions(version, target);
  switch (operator) {
    case ">=":
      return compared >= 0;
    case "<=":
      return compared <= 0;
    case ">":
      return compared > 0;
    case "<":
      return compared < 0;
    case "^":
      return compared >= 0 && compareSemverVersions(version, nextVersion(target, 0)) < 0;
    case "~":
      return compared >= 0 && compareSemverVersions(version, nextVersion(target, 1)) < 0;
    default:
      return compared === 0;
  }
};

/** Fabric: an array is "any of", and spaces inside one string are "all of". */
export const matchesFabricVersion = (
  version: string,
  predicate: string | ReadonlyArray<string>,
): boolean =>
  (typeof predicate === "string" ? [predicate] : predicate).some((option) =>
    option
      .trim()
      .split(/\s+/)
      .every((term) => matchesFabricTerm(version, term)),
  );

/** Forge and NeoForge use Maven ranges, such as `[1.20.1,1.21)`. A bare version is a minimum. */
export const matchesMavenRange = (version: string, range: string): boolean => {
  const sets = [...range.matchAll(/([[(])([^\])]*)([\])])/g)];
  if (sets.length === 0) return compareSemverVersions(version, range.trim()) >= 0;
  return sets.some(([, open, body = "", close]) => {
    const bounds = body.split(",").map((bound) => bound.trim());
    const [low = "", high = low] = bounds;
    const fromLow = low === "" ? 1 : compareSemverVersions(version, low);
    const fromHigh = high === "" ? -1 : compareSemverVersions(version, high);
    return (
      (open === "[" ? fromLow >= 0 : fromLow > 0) && (close === "]" ? fromHigh <= 0 : fromHigh < 0)
    );
  });
};

/** Build tools leave placeholders such as `${file.jarVersion}` in some jars. */
const known = (value: string | undefined) =>
  value === undefined || value.trim() === "" || /[$@{}]/.test(value) ? undefined : value.trim();

function parseFabric(text: string): ModMetadata | null {
  // Fabric Loader accepts raw line breaks inside strings; JSON does not.
  const mod = Option.getOrNull(decodeFabric(text.replace(/\s+/g, " ")));
  if (mod === null) return null;
  const minecraft = mod.depends?.minecraft;
  return {
    loader: "fabric",
    id: mod.id,
    name: known(mod.name) ?? mod.id,
    version: known(mod.version) ?? null,
    supportsMinecraft:
      minecraft === undefined ? null : (version) => matchesFabricVersion(version, minecraft),
    requires: Object.keys(mod.depends ?? {}),
    bundlesMods: (mod.jars ?? []).length > 0,
  };
}

const tomlString = (block: string, key: string) =>
  new RegExp(`^\\s*${key}\\s*=\\s*(["'])(.*?)\\1`, "m").exec(block)?.[2];

function parseForgeToml(text: string, loader: MinecraftModLoader): ModMetadata | null {
  const tables = text.split(/^\s*(?=\[\[)/m);
  const mod = tables.find((table) => /^\[\[\s*mods\s*\]\]/.test(table));
  const id = mod === undefined ? undefined : known(tomlString(mod, "modId"));
  if (mod === undefined || id === undefined) return null;
  const dependencies = tables.filter((table) => /^\[\[\s*dependencies\./.test(table));
  const minecraft = dependencies.find((table) => tomlString(table, "modId") === "minecraft");
  const range = minecraft === undefined ? undefined : tomlString(minecraft, "versionRange");
  return {
    loader,
    id,
    name: known(tomlString(mod, "displayName")) ?? id,
    version: known(tomlString(mod, "version")) ?? null,
    supportsMinecraft: range ? (version) => matchesMavenRange(version, range) : null,
    requires: dependencies
      .filter(
        (table) =>
          /^\s*mandatory\s*=\s*true/m.test(table) || tomlString(table, "type") === "required",
      )
      .flatMap((table) => tomlString(table, "modId") ?? []),
    bundlesMods: false,
  };
}

function parseLegacyForge(text: string): ModMetadata | null {
  const decoded = Option.getOrNull(decodeLegacyForge(text.replace(/\s+/g, " ")));
  const mod = decoded === null ? undefined : ("modList" in decoded ? decoded.modList : decoded)[0];
  if (mod === undefined) return null;
  const minecraft = known(mod.mcversion?.replace(/[[\]]/g, ""));
  return {
    loader: "forge",
    id: mod.modid,
    name: known(mod.name) ?? mod.modid,
    version: known(mod.version) ?? null,
    supportsMinecraft: minecraft === undefined ? null : (version) => version === minecraft,
    requires: [],
    bundlesMods: false,
  };
}

export function parseModMetadata(
  files: Partial<Record<ModMetadataFile, string>>,
): ReadonlyArray<ModMetadata> {
  const fabric = files["fabric.mod.json"];
  const neoforge = files["META-INF/neoforge.mods.toml"];
  const forge = files["META-INF/mods.toml"];
  const legacy = files["mcmod.info"];
  return [
    fabric === undefined ? null : parseFabric(fabric),
    neoforge === undefined ? null : parseForgeToml(neoforge, "neoforge"),
    forge !== undefined
      ? parseForgeToml(forge, "forge")
      : legacy === undefined
        ? null
        : parseLegacyForge(legacy),
  ].filter((entry) => entry !== null);
}
