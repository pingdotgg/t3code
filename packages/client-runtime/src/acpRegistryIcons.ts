import { resolveOfficialAcpRegistryIconUrl } from "@t3tools/contracts/acpRegistry";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

/**
 * Loads the registry icon of every listed provider before a view asks for it, so it draws together
 * with the bundled icons. An icon that failed is tried again when the provider list next changes.
 */
export function startAcpRegistryIconPrefetch(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly providersByEnvironmentAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>
  >;
  readonly prefetch: (iconUrl: string) => Promise<unknown>;
}): () => void {
  const requested = new Set<string>();
  return input.registry.subscribe(
    input.providersByEnvironmentAtom,
    (providersByEnvironment) => {
      for (const { driver, iconUrl } of [...providersByEnvironment.values()].flat()) {
        const url = driver === "acpRegistry" ? resolveOfficialAcpRegistryIconUrl(iconUrl) : null;
        if (url === null || requested.has(url)) continue;
        requested.add(url);
        input.prefetch(url).catch(() => requested.delete(url));
      }
    },
    { immediate: true },
  );
}
