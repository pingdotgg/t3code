import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  ServerProviderAuth,
  ServerProviderUpdateRequiredModel,
} from "@t3tools/contracts/server";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import { codexModelFamily } from "@t3tools/shared/model";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const CODEX_MATCHING: ModelCatalog.CatalogMatching = { family: codexModelFamily };

// Plan labels and workspace IDs come from a separate, optional rate-limit read.
export const sameCodexCatalog = (
  previous: ServerProviderAuth,
  next: ServerProviderAuth,
  endpoint: string | null | undefined = next.endpoint,
): boolean =>
  previous.status === next.status &&
  previous.type === next.type &&
  previous.subscriptionSharing === next.subscriptionSharing &&
  previous.profileId === next.profileId &&
  previous.email?.toLowerCase() === next.email?.toLowerCase() &&
  (!previous.workspaceId || !next.workspaceId || previous.workspaceId === next.workspaceId) &&
  (endpoint === null || previous.endpoint === endpoint);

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
