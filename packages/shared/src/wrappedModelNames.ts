import type { ServerProvider } from "@t3tools/contracts/server";

// This public file also backs manifest updates for installed servers.
import manifest from "../../../apps/server/src/provider/model-manifest.json" with { type: "json" };
import { listsVendorModels, modelIdCandidates } from "./model.ts";
import { EVERYONE } from "./wrappedEveryone.ts";
import { retiredVendorName, WRAPPED_VENDOR_NAMES, wrappedModelName } from "./wrappedReport.ts";

interface NamedModel {
  readonly slug: string;
  readonly name: string;
}

interface CatalogModel extends NamedModel {
  readonly aliases?: ReadonlyArray<string> | undefined;
}

const byId = (models: ReadonlyArray<CatalogModel>): ReadonlyMap<string, NamedModel> =>
  new Map(
    models.flatMap(({ slug, name, aliases = [] }) =>
      [slug, ...aliases].map((id) => [id, { slug, name }] as const),
    ),
  );

const PUBLIC_MODELS = byId([
  // OpenCode can list private names. Use only the published Go IDs, including
  // the previous Flash model available during the Wrapped year.
  { slug: "opencode-go/deepseek-v4-flash", name: "DeepSeek V4 Flash" },
  {
    slug: "opencode-go/deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    aliases: ["opencode-go/deepseek-v4.1-flash-fast"],
  },
  { slug: "opencode-go/deepseek-v4-pro", name: "DeepSeek V4 Pro" },
  ...Object.values(manifest.providers).flatMap<CatalogModel>((catalog) => catalog.models),
]);

/**
 * Names a stored model id from the user's own aliases or public listings. A model only its vendor
 * lists, or a retired driver ran, goes by the provider's name, and any other id has none: people
 * share Wrapped, and it can be private or unreleased.
 */
export function makeModelResolver(
  aliases: ReadonlyMap<string, string>,
  providers: ReadonlyArray<ServerProvider>,
): (id: string, ranBy?: string | null) => NamedModel | null {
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
  // Runs store the provider instance, which has another name than its driver when the user added it.
  const drivers = new Map<string, string>(
    providers.map(({ instanceId, driver }) => [instanceId, driver]),
  );
  const resolved = new Map<string, NamedModel | null>();
  const resolve = (id: string) => {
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
  return (id, ranBy) => {
    const model = resolve(id);
    if (model || !ranBy) return model;
    const driver = drivers.get(ranBy) ?? ranBy;
    const name = retiredVendorName(driver);
    // The slug picks the logo, and a custom id can hold another lab's name.
    return name === undefined ? null : { slug: driver, name };
  };
}
