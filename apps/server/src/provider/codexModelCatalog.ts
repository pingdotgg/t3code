import type { ServerProvider, ServerProviderUpdateRequiredModel } from "@t3tools/contracts";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import { codexModelFamily } from "@t3tools/shared/model";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "@t3tools/contracts";

const CODEX_MATCHING: ModelCatalog.CatalogMatching = { family: codexModelFamily };

const CodexModelAdapter = Schema.Struct({
  codex: Schema.optional(Schema.Struct({ minVersion: Schema.optional(TrimmedNonEmptyString) })),
});
const decodeCodexModelAdapter = Schema.decodeUnknownOption(CodexModelAdapter);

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
    const minVersion = Option.getOrUndefined(decodeCodexModelAdapter(entry.adapter ?? {}))?.codex
      ?.minVersion;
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

export const codexModelsIncomplete = (
  provider: Pick<ServerProvider, "status" | "modelsIncomplete">,
) => provider.modelsIncomplete ?? provider.status !== "ready";

const accountFields = ["profileId", "email", "workspaceId"] as const;

// A usage timeout can omit the workspace. Only a known change invalidates a removal.
export const codexAccountChanged = (prior: ServerProvider["auth"], auth: ServerProvider["auth"]) =>
  (auth.type !== undefined && prior.type !== undefined && auth.type !== prior.type) ||
  accountFields.some((key) => auth[key] && prior[key] && auth[key] !== prior[key]);

// A session can miss a successful refresh between turns. Preserve the last confirmed list
// on transient failures here, where every probe runs, so a removed model stays removed.
export function makeCodexCatalog() {
  let previous: Pick<ServerProvider, "auth" | "models" | "version"> | undefined;
  const observe = (provider: ServerProvider) => {
    const { auth, models } = provider;
    if (!provider.enabled || auth.status === "unauthenticated") {
      previous = undefined;
    } else if (!codexModelsIncomplete(provider)) {
      previous = { auth, models, version: provider.version };
    } else if (previous && auth.status === "authenticated") {
      const prior = previous.auth;
      if (codexAccountChanged(prior, auth)) {
        previous = undefined;
      } else if (
        prior.status === auth.status &&
        accountFields.every((key) => auth[key] === prior[key])
      ) {
        return { ...provider, models: previous.models };
      }
    }
    return provider;
  };
  return {
    observe,
    // With unknown auth the last catalog may rule out a model, but cannot grant access.
    forSession: (provider: ServerProvider) =>
      previous && codexModelsIncomplete(provider)
        ? { ...provider, lastCatalog: previous }
        : provider,
  };
}
