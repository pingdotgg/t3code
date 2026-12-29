import type { ServerProvider } from "@t3tools/contracts/server";
import { EVERYONE } from "@t3tools/shared/wrappedEveryone";
import {
  retiredVendorName,
  WRAPPED_VENDOR_NAMES,
  wrappedModelName,
} from "@t3tools/shared/wrappedReport";

import { BUNDLED_MODEL_MANIFEST } from "../provider/ModelManifest.ts";

const DATED_SNAPSHOT = /-\d{8}$/u;
const EFFORT_SUFFIX = /-(?:minimal|low|medium|high|xhigh|max)$/u;
const VENDOR_CATALOG_DRIVERS: ReadonlySet<string> = new Set(["cursor", "grok", "kiro", "muse"]);
const CLAUDE_INDIRECT_AUTH: ReadonlySet<string> = new Set(["bedrock", "cloudProvider"]);
const SIGNS_IN_TO_VENDOR: Readonly<Record<string, (type: string | undefined) => boolean>> = {
  antigravity: (type) => type === "oauth-personal" || type === "gemini-api-key",
  codex: (type) => type === "chatgpt" || type === "apiKey",
  claudeAgent: (type) => type !== undefined && !CLAUDE_INDIRECT_AUTH.has(type),
};

const listsVendorModels = ({ driver, auth, status, modelsIncomplete }: ServerProvider) =>
  status === "ready" &&
  modelsIncomplete !== true &&
  auth.endpoint === undefined &&
  auth.endpointUnknown !== true &&
  auth.type !== "customEndpoint" &&
  (VENDOR_CATALOG_DRIVERS.has(driver) ||
    (Object.hasOwn(SIGNS_IN_TO_VENDOR, driver) && SIGNS_IN_TO_VENDOR[driver]!(auth.type)));

export function modelIdCandidates(model: string): ReadonlyArray<string> {
  const leaf = model.slice(model.lastIndexOf("/") + 1);
  return [model, leaf, leaf.replace(DATED_SNAPSHOT, ""), leaf.replace(EFFORT_SUFFIX, "")];
}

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

/**
 * Names a stored model id from the user's own aliases or the manifest. A model only its vendor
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
      candidates.map((candidate) => MANIFEST_MODELS.get(candidate)).find(Boolean) ??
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
