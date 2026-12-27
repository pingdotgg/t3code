import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  ServerProviderModel,
  ServerProviderUpdateRequiredModel,
} from "@t3tools/contracts/server";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import { codexModelFamily } from "@t3tools/shared/model";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const CODEX_MATCHING: ModelCatalog.CatalogMatching = { family: codexModelFamily };

const CodexModelAdapter = Schema.Struct({
  codex: Schema.optional(Schema.Struct({ minVersion: Schema.optional(TrimmedNonEmptyString) })),
});
const decodeCodexModelAdapter = Schema.decodeUnknownOption(CodexModelAdapter);

const codexMinVersion = (entry: ModelCatalog.ProviderCatalogModel | undefined) =>
  Option.getOrUndefined(decodeCodexModelAdapter(entry?.adapter ?? {}))?.codex?.minVersion;

/** The models one Codex version listed when the provider check asked it. */
export interface CodexProbedModels {
  readonly version: string;
  readonly slugs: ReadonlyArray<string>;
}

/** Like Codex: a listed slug covers every slug it starts, also behind one `namespace/`. */
export const codexKnowsModel = (listedSlugs: ReadonlyArray<string>, slug: string) => {
  const suffix = slug.replace(/^[\w-]+\/(?=[^/]*$)/, "");
  return listedSlugs.some((listed) => slug.startsWith(listed) || suffix.startsWith(listed));
};

/** Codex catalogs omit models released after the installed CLI. */
function codexUpdateRequiredModels(
  catalog: ModelCatalog.ProviderCatalog | undefined,
  draft: ServerProviderDraft,
): ReadonlyArray<ServerProviderUpdateRequiredModel> {
  const version = draft.version?.replace(/^v/, "");
  if (!catalog || !version || parseSemver(version) === null) return [];
  const discovered = new Set(draft.models.map((model) => codexModelFamily(model.slug)));
  return catalog.models.flatMap((entry) => {
    if (entry.status !== "current" || discovered.has(codexModelFamily(entry.slug))) return [];
    const minVersion = codexMinVersion(entry);
    if (!minVersion || parseSemver(minVersion) === null) return [];
    if (compareSemverVersions(version, minVersion) >= 0) return [];
    return [
      {
        slug: entry.slug,
        name: entry.name,
        ...(entry.badge ? { badge: entry.badge } : {}),
        minVersion,
      },
    ];
  });
}

export function applyCodexModelCatalog(
  draft: ServerProviderDraft,
  catalog: ModelCatalog.ProviderCatalog | undefined,
): ServerProviderDraft {
  const updateRequiredModels = codexUpdateRequiredModels(catalog, draft);
  return {
    ...ModelCatalog.applyModelCatalog(draft, catalog, CODEX_MATCHING),
    ...(updateRequiredModels.length > 0 ? { updateRequiredModels } : {}),
  };
}

/**
 * A ChatGPT account lists models newer than the installed Codex. Codex runs those on fallback
 * settings that send every tool with each request, so they need an update instead of a picker row.
 * One the user entered runs anyway. It stays, because T3 sends the right effort only for a model in
 * this list, but custom and last, so that nothing picks it by default.
 */
export function withholdModelsUnknownToCodex(
  accountModels: ReadonlyArray<ServerProviderModel>,
  codexModels: ReadonlyArray<ServerProviderModel>,
  codexVersion: string,
  catalog: ModelCatalog.ProviderCatalog | undefined,
  customSlugs: ReadonlyArray<string> = [],
): Pick<ServerProviderDraft, "models" | "updateRequiredModels"> {
  const installed = parseSemver(codexVersion);
  // Without Codex's own list there is nothing to compare, and the picker must not go empty.
  if (codexModels.length === 0 || installed === null) return { models: accountModels };
  const listedSlugs = codexModels.map((model) => model.slug);
  const known = accountModels.filter((model) => codexKnowsModel(listedSlugs, model.slug));
  const others = accountModels.filter((model) => !known.includes(model));
  const custom = others.filter((model) => customSlugs.includes(model.slug));
  const unknown = others.filter((model) => !custom.includes(model));
  const models = [...known, ...custom.map((model) => ({ ...model, isCustom: true }))];
  if (unknown.length === 0) return { models };
  // The manifest can lag a new model; all that is certain then is that this version lacks it.
  const nextVersion = `${installed.major}.${installed.minor}.${installed.patch + 1}`;
  return {
    models,
    updateRequiredModels: unknown.map(({ slug, name }) => {
      const minVersion = codexMinVersion(catalog?.models.find((entry) => entry.slug === slug));
      return {
        slug,
        name,
        minVersion:
          minVersion && compareSemverVersions(minVersion, codexVersion) > 0
            ? minVersion
            : nextVersion,
      };
    }),
  };
}
