import type { ServerProvider } from "@t3tools/contracts/server";
import { EVERYONE } from "@t3tools/shared/wrappedEveryone";
import {
  WRAPPED_OPENCODE_GO_MODELS,
  WRAPPED_VENDOR_NAMES,
  wrappedModelName,
} from "@t3tools/shared/wrappedReport";

import { BUNDLED_MODEL_MANIFEST } from "../provider/ModelManifest.ts";
import { listsVendorModels, modelIdCandidates } from "../telemetry/ProviderDimensions.ts";

interface NamedModel {
  readonly slug: string;
  readonly name: string;
}

const byId = (
  models: ReadonlyArray<{
    slug: string;
    name: string;
    aliases?: ReadonlyArray<string> | undefined;
  }>,
): ReadonlyMap<string, NamedModel> =>
  new Map(
    models.flatMap(({ slug, name, aliases = [] }) =>
      [slug, ...aliases].map((id) => [id, { slug, name }] as const),
    ),
  );

const PUBLIC_MODELS = byId([
  ...Array.from(WRAPPED_OPENCODE_GO_MODELS, ([slug, name]) => ({ slug, name })),
  ...Object.values(BUNDLED_MODEL_MANIFEST.providers ?? {}).flatMap((catalog) => catalog.models),
]);

/**
 * Names a stored model id from the user's own aliases or public listings. A model only its vendor
 * lists goes by the provider's name, and any other id has none: people share Wrapped, and it can be
 * private or unreleased.
 */
export function makeModelResolver(
  aliases: ReadonlyMap<string, string>,
  providers: ReadonlyArray<ServerProvider>,
): (id: string) => NamedModel | null {
  const listed = byId(
    providers.filter(listsVendorModels).flatMap(({ driver, models }) => {
      const vendor = WRAPPED_VENDOR_NAMES[driver];
      return models.flatMap((model) => {
        if (model.isCustom) return [];
        // The manifest has these labs' public models. A sign-in can also list early-access ones.
        if (model.slug in EVERYONE.launched) return [model];
        return vendor === undefined ? [] : [{ ...model, name: vendor }];
      });
    }),
  );
  const resolved = new Map<string, NamedModel | null>();
  return (id) => {
    const known = resolved.get(id);
    if (known !== undefined) return known;
    const candidates = modelIdCandidates(aliases.get(id) ?? id);
    const found =
      candidates.map((candidate) => PUBLIC_MODELS.get(candidate)).find(Boolean) ??
      candidates.map((candidate) => listed.get(candidate)).find(Boolean);
    const model = found ? { slug: found.slug, name: wrappedModelName(found.name) } : null;
    resolved.set(id, model);
    return model;
  };
}
