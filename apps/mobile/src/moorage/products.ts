import { useAtomValue } from "@effect/atom-react";
import { chooseProductsHome, productEntriesOf } from "@t3tools/client-runtime/moorage-products";
import { repositoryKey } from "@t3tools/client-runtime/moorage-repositories";
import type { ProductEntry } from "@t3tools/client-runtime/moorage-sample-work";
import { createMoorageProductsEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-products";
import { EnvironmentId, type MoorageProductsList } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { loadPreferences, savePreferencesPatch } from "../persistence/imperative";
import { appAtomRegistry } from "../state/atom-registry";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";

/**
 * The Products and Projects of the one server that keeps them, chosen as on the web (see
 * MOORAGE.md). The phone has no server of its own; the one it chose is kept across starts.
 */
const productsEnvironment = createMoorageProductsEnvironmentAtoms(connectionAtomRuntime);

const rememberedHomeAtom = Atom.make<EnvironmentId | null>(null).pipe(Atom.keepAlive);
const hydratedAtom = Atom.make(false).pipe(Atom.keepAlive);

void loadPreferences()
  .then(({ moorageProductsHome }) => {
    if (moorageProductsHome !== undefined && appAtomRegistry.get(rememberedHomeAtom) === null)
      appAtomRegistry.set(rememberedHomeAtom, EnvironmentId.make(moorageProductsHome));
  })
  .catch(() => undefined)
  .finally(() => appAtomRegistry.set(hydratedAtom, true));

const capabilitiesOf = (get: Atom.AtomContext, environmentId: EnvironmentId) =>
  get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities ?? null;

const homeAtom = Atom.make((get) => {
  if (!get(hydratedAtom)) return { home: null, waiting: true };
  const servers = [...get(environmentPresentations.presentationsAtom)];
  return chooseProductsHome(
    servers.map(([id, presentation]) => {
      const capabilities = capabilitiesOf(get, id);
      return {
        id,
        keepsProducts: capabilities === null ? null : capabilities.moorageProducts === true,
        starting: presentation.connection.phase === "connecting",
        exampleWork: capabilities?.moorageExampleWork === true,
      };
    }),
    null,
    get(rememberedHomeAtom),
  );
});

export interface MobileProducts {
  readonly products: ReadonlyArray<ProductEntry>;
  /** Nothing to show yet, but there may be: the list waits instead of saying it is empty. */
  readonly loading: boolean;
}

const NONE: ReadonlyArray<ProductEntry> = [];
const entriesCache = new WeakMap<MoorageProductsList, Map<boolean, ReadonlyArray<ProductEntry>>>();

const productsAtom = Atom.make((get): MobileProducts => {
  const { home, waiting } = get(homeAtom);
  if (home === null) return { products: NONE, loading: waiting };
  const result = get(productsEnvironment.list({ environmentId: home, input: {} }));
  const list = Option.getOrNull(AsyncResult.value(result));
  if (list === null) return { products: NONE, loading: true };
  const exampleWork = capabilitiesOf(get, home)?.moorageExampleWork === true;
  const byExample = entriesCache.get(list) ?? new Map<boolean, ReadonlyArray<ProductEntry>>();
  entriesCache.set(list, byExample);
  const products = byExample.get(exampleWork) ?? productEntriesOf(list.products, exampleWork);
  byExample.set(exampleWork, products);
  const before = Option.getOrNull(get.self<MobileProducts>());
  return before?.products === products && !before.loading ? before : { products, loading: false };
});

const repositoriesAtom = Atom.make((get): ReadonlyArray<string> => {
  const keys = get(productsAtom).products.flatMap((product) =>
    product.projects.flatMap((project) => repositoryKey(project.repository) ?? []),
  );
  const before = Option.getOrNull(get.self<ReadonlyArray<string>>());
  return before !== null &&
    before.length === keys.length &&
    before.every((key, index) => key === keys[index])
    ? before
    : keys;
});

appAtomRegistry.subscribe(
  homeAtom,
  ({ home }) => {
    if (home === null || home === appAtomRegistry.get(rememberedHomeAtom)) return;
    appAtomRegistry.set(rememberedHomeAtom, home);
    void savePreferencesPatch({ moorageProductsHome: home }).catch(() => undefined);
  },
  { immediate: true },
);

export const useProducts = () => useAtomValue(productsAtom);

/** The keys of the Projects' repositories, which the pull request and issue lists never hide. */
export const useProjectRepositories = () => useAtomValue(repositoriesAtom);
