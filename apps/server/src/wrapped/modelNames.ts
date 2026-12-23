import type { ServerProvider } from "@t3tools/contracts";
import { EVERYONE } from "@t3tools/shared/wrappedEveryone";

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

const MANIFEST_MODELS = byId(
  Object.values(BUNDLED_MODEL_MANIFEST.providers ?? {}).flatMap((catalog) => catalog.models),
);

/** "Claude Opus 5.5" and "Gemini 3.8 Flash (High)" are "Opus 5.5" and "Gemini 3.8 Flash" here. */
const shortName = (name: string) =>
  name.replace(/^Claude /u, "").replace(/ \((?:Minimal|Low|Medium|High|Max)\)$/u, "");

/**
 * Names a stored model id from the user's own aliases, the manifest, or a vendor's own list. Any
 * other id has no name: people share Wrapped, and it can be private or unreleased.
 */
export function makeModelResolver(
  aliases: ReadonlyMap<string, string>,
  providers: ReadonlyArray<ServerProvider>,
): (id: string) => NamedModel | null {
  const listed = byId(
    providers.filter(listsVendorModels).flatMap((provider) =>
      provider.models.filter(
        (model) =>
          !model.isCustom &&
          // The manifest has these labs' public models. A sign-in can also list early-access ones.
          (model.slug in EVERYONE.launched ||
            BUNDLED_MODEL_MANIFEST.providers?.[provider.driver] === undefined),
      ),
    ),
  );
  const resolved = new Map<string, NamedModel | null>();
  return (id) => {
    const known = resolved.get(id);
    if (known !== undefined) return known;
    const candidates = modelIdCandidates(aliases.get(id) ?? id);
    const found =
      candidates.map((candidate) => MANIFEST_MODELS.get(candidate)).find(Boolean) ??
      candidates.map((candidate) => listed.get(candidate)).find(Boolean);
    const model = found ? { slug: found.slug, name: shortName(found.name) } : null;
    resolved.set(id, model);
    return model;
  };
}
