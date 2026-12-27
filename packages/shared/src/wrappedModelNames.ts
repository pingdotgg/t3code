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

/**
 * Every chat model OpenCode Go published in the Wrapped year that the manifest lacks, retired ones
 * too. Fixed labels, because OpenCode itself can list private names. Price and speed variants share
 * their model's name.
 */
const OPENCODE_GO_NAMES: Readonly<Record<string, string>> = {
  "beam-contributor": "Beam",
  "beam-free": "Beam",
  "cat-jam-free": "Cat Jam",
  "crouton-alpha-free": "Crouton Alpha",
  "deepseek-flash": "DeepSeek V4.1 Flash",
  "deepseek-v4-flash": "DeepSeek V4 Flash",
  "deepseek-v4-flash-vision-exp": "DeepSeek V4 Flash Vision Exp",
  "deepseek-v4-pro": "DeepSeek V4 Pro",
  "deepseek-v4.1-flash": "DeepSeek V4.1 Flash",
  "deepseek-v4.1-flash-fast": "DeepSeek V4.1 Flash",
  "gemini-4-argon-contributor": "Gemini 4 Argon",
  "glm-5": "GLM-5",
  "glm-5.1": "GLM-5.1",
  "glm-5.2": "GLM-5.2",
  "glm-5.3": "GLM-5.3",
  "glm-5.3-fast": "GLM-5.3",
  "glm-5.3-flash": "GLM-5.3-Flash",
  "glm-5.4": "GLM-5.4",
  "grok-4.5": "Grok 4.5",
  "grok-4.6": "Grok 4.6",
  "grok-4.7": "Grok 4.7",
  "hungerg-free": "HungerG",
  hy3: "Hy3",
  "hy3-preview": "Hy3 preview",
  hy4: "Hy4",
  "hy4-flash": "Hy4.1 flash",
  "hy4-flash-free": "Hy4 flash",
  "hy4-preview": "Hy4 preview",
  "iceman-contributor-free": "Iceman",
  "kimi-k2.5": "Kimi K2.5",
  "kimi-k2.6": "Kimi K2.6",
  "kimi-k2.7-code": "Kimi K2.7 Code",
  "kimi-k3": "Kimi K3",
  "kimi-k3.1-pro": "Kimi K3.1 Pro",
  "kimi-k3.1-pro-fast": "Kimi K3.1 Pro",
  "kimi-k3.2-flash": "Kimi K3.2 Flash",
  "longcat-2.0": "LongCat-2.0",
  "longcat-2.5": "LongCat-2.5",
  "longcat-2.5-free": "LongCat-2.5",
  "longcat-2.5-preview-free": "LongCat 2.5 Preview",
  "mimo-v2-omni": "MiMo V2 Omni",
  "mimo-v2-pro": "MiMo V2 Pro",
  "mimo-v2.5": "MiMo V2.5",
  "mimo-v2.5-omni": "MiMo V2.5",
  "mimo-v2.5-pro": "MiMo V2.5 Pro",
  "mimo-v2.6-flash": "MiMo-V2.6-Flash",
  "mimo-v2.6-pro": "MiMo-V2.6-Pro",
  "minimax-m2.5": "MiniMax-M2.5",
  "minimax-m2.7": "MiniMax-M2.7",
  "minimax-m3": "MiniMax-M3",
  "minimax-m3.1-flash": "MiniMax M3.1 Flash",
  "minimax-m3.1-flash-free": "MiniMax M3.1 Flash",
  "minimax-m4": "MiniMax M4",
  "muse-ember-1.1": "Muse Ember 1.1",
  "muse-ember-1.1-free": "Muse Ember 1.1",
  "muse-spark-1.2": "Muse Spark 1.2",
  "muse-spark-1.2-contributor": "Muse Spark 1.2",
  "muse-spark-1.3-contributor": "Muse Spark 1.3",
  "omen-alpha": "Omen Alpha",
  "ox-alpha-free": "Ox Alpha",
  "qwen3.5-plus": "Qwen3.5 Plus",
  "qwen3.6-plus": "Qwen3.6 Plus",
  "qwen3.7-max": "Qwen3.7 Max",
  "qwen3.7-plus": "Qwen3.7 Plus",
  "qwen3.8-flash": "Qwen3.8 Flash",
  "qwen3.8-max": "Qwen3.8 Max",
  "qwen4-max": "Qwen4 Max",
  "space-bunny": "Space Bunny",
  "space-bunny-free": "Space Bunny",
  "step-5": "Step 5",
  "step-5-preview": "Step 5 Preview",
  "step-5-preview-free": "Step 5 Preview",
  "subq-savant-1.4": "SubQ Savant 1.4",
  "subq-savant-1.4-free": "SubQ Savant 1.4",
  "subq-savant-1.5": "SubQ Savant 1.5",
  "union-alpha": "Union Alpha",
};

const PUBLIC_MODELS = byId([
  ...Object.entries(OPENCODE_GO_NAMES).map(([id, name]) => ({ slug: `opencode-go/${id}`, name })),
  // Launched, but only Antigravity's own list has it.
  { slug: "gemini-4-neon", name: "Gemini 4 Neon" },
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
  // These drivers go by a fixed name, so a list kept from before a failed probe is safe to use.
  const vendorListed = new Set(
    providers.flatMap(({ driver, models }) =>
      driver in WRAPPED_VENDOR_NAMES
        ? models.flatMap(({ slug, isCustom }) => (isCustom ? [] : [`${driver} ${slug}`]))
        : [],
    ),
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
    const slug = modelIdCandidates(aliases.get(id) ?? id).find((candidate) =>
      vendorListed.has(`${driver} ${candidate}`),
    );
    if (slug !== undefined) return { slug, name: WRAPPED_VENDOR_NAMES[driver]! };
    const name = retiredVendorName(driver);
    // The slug picks the logo, and a custom id can hold another lab's name.
    return name === undefined ? null : { slug: driver, name };
  };
}
