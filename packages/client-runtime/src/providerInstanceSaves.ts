import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
import * as Equal from "effect/Equal";

import type { ProviderInstanceRow } from "./providerInstanceSettings.ts";

/** Undefined is an instance with no saved entry, such as a default one after a reset. */
type Version = ProviderInstanceConfig | undefined;

/**
 * One instance as its editor sees it. A save's reply stands in until the config stream catches up,
 * so the next edit starts from what was saved. Once the stream has passed a reply it never returns.
 */
export interface ProviderInstanceSaves {
  readonly streamed: Version;
  readonly reply: { readonly instance: Version } | null;
  /** Versions older than `reply` that the stream can still show. */
  readonly older: ReadonlyArray<Version>;
  readonly inFlight: {
    readonly older: ReadonlyArray<Version>;
    /** What the stream showed since the save started. */
    readonly seen: ReadonlyArray<Version>;
  } | null;
}

const includes = (versions: ReadonlyArray<Version>, version: Version) =>
  versions.some((candidate) => Equal.equals(candidate, version));

export const trackProviderInstance = (streamed: Version): ProviderInstanceSaves => ({
  streamed,
  reply: null,
  older: [],
  inFlight: null,
});

/** Returns `saves` itself while the stream shows the same version. */
export function observeProviderInstance(
  saves: ProviderInstanceSaves,
  streamed: Version,
): ProviderInstanceSaves {
  if (Equal.equals(saves.streamed, streamed)) return saves;
  const waiting =
    saves.reply !== null &&
    !Equal.equals(saves.reply.instance, streamed) &&
    includes(saves.older, streamed);
  return {
    streamed,
    reply: waiting ? saves.reply : null,
    older: waiting ? saves.older : [],
    inFlight: saves.inFlight && {
      ...saves.inFlight,
      seen: [...saves.inFlight.seen, streamed],
    },
  };
}

export const startProviderInstanceSave = (saves: ProviderInstanceSaves): ProviderInstanceSaves => ({
  ...saves,
  inFlight: {
    older: [...saves.older, saves.streamed, ...(saves.reply ? [saves.reply.instance] : [])],
    seen: [],
  },
});

/** `saved` is null when the save failed. */
export function finishProviderInstanceSave(
  saves: ProviderInstanceSaves,
  saved: { readonly instance: Version } | null,
): ProviderInstanceSaves {
  const { inFlight, streamed } = saves;
  if (inFlight === null || saved === null) return { ...saves, inFlight: null };
  const older = inFlight.older.filter((version) => !Equal.equals(version, saved.instance));
  const behind = includes(older, streamed) && !includes(inFlight.seen, saved.instance);
  // Saving back to the version the stream still shows: it may yet show the ones in between.
  const unmoved = Equal.equals(streamed, saved.instance) && inFlight.seen.length === 0;
  return behind || (unmoved && older.length > 0)
    ? { streamed, reply: saved, older, inFlight: null }
    : { streamed, reply: null, older: [], inFlight: null };
}

/** The row to show and edit, or undefined once a custom instance is deleted. */
export function savedProviderInstanceRow(
  saves: ProviderInstanceSaves,
  row: ProviderInstanceRow | undefined,
): ProviderInstanceRow | undefined {
  if (row === undefined) return undefined;
  const explicitInstance = saves.reply ? saves.reply.instance : saves.streamed;
  return explicitInstance === undefined && !row.isDefault
    ? undefined
    : { ...row, explicitInstance };
}

type Fields = Readonly<Record<string, unknown>>;

const asFields = (value: unknown): Fields | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : null;

function rebaseFields(
  base: Fields,
  next: Fields,
  latest: Fields,
  rebase: (key: string, base: unknown, next: unknown, latest: unknown) => unknown,
): Fields {
  const rebased: Record<string, unknown> = { ...latest };
  for (const key of new Set([...Object.keys(base), ...Object.keys(next)])) {
    if (Equal.equals(base[key], next[key])) continue;
    const value = Equal.equals(base[key], latest[key])
      ? next[key]
      : rebase(key, base[key], next[key], latest[key]);
    if (value === undefined) delete rebased[key];
    else rebased[key] = value;
  }
  return rebased;
}

type Environment = NonNullable<ProviderInstanceConfig["environment"]>;

function rebaseEnvironment(
  base: Environment = [],
  next: Environment = [],
  latest: Environment = [],
): Environment {
  const changed = (from: Environment, to: Environment) =>
    from.filter((entry) => !to.some((candidate) => Equal.equals(candidate, entry)));
  const written = changed(next, base);
  const replaced = new Set([...changed(base, next), ...written].map((entry) => entry.name));
  return [...latest.filter((entry) => !replaced.has(entry.name)), ...written];
}

/**
 * An edit made against `base`, carried over to `latest`. A save replaces the whole instance, so one
 * made before the previous save landed must bring that save's changes along.
 */
export function rebaseProviderInstance(
  base: ProviderInstanceConfig,
  next: ProviderInstanceConfig,
  latest: ProviderInstanceConfig,
): ProviderInstanceConfig {
  if (Equal.equals(base, latest)) return next;
  return rebaseFields({ ...base }, { ...next }, { ...latest }, (key, before, after, current) => {
    if (key === "environment") {
      return rebaseEnvironment(
        before as Environment | undefined,
        after as Environment | undefined,
        current as Environment | undefined,
      );
    }
    const fields = [before ?? {}, after ?? {}, current ?? {}].map(asFields);
    return key === "config" && fields.every((value) => value !== null)
      ? rebaseFields(fields[0]!, fields[1]!, fields[2]!, (_key, _before, edited) => edited)
      : after;
  }) as unknown as ProviderInstanceConfig;
}
