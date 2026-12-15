import { useAtomValue } from "@effect/atom-react";
import { chooseProductsHome, productEntriesOf } from "@t3tools/client-runtime/moorage-products";
import type { ProductEntry } from "@t3tools/client-runtime/moorage-sample-work";
import { createMoorageProductsEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-products";
import type { EnvironmentId, MoorageProductsList } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../state/atom-registry";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";

/**
 * The Products and Projects of the one server that keeps them, as on the web (see MOORAGE.md).
 * The phone has no server of its own, so the first that keeps them is used, and stays chosen.
 */
const productsEnvironment = createMoorageProductsEnvironmentAtoms(connectionAtomRuntime);

const rememberedHomeAtom = Atom.make<EnvironmentId | null>(null).pipe(Atom.keepAlive);

const capabilitiesOf = (get: Atom.AtomContext, environmentId: EnvironmentId) =>
  get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities ?? null;

const homeAtom = Atom.make((get) => {
  const servers = [...get(environmentPresentations.presentationsAtom).keys()];
  const { home, waiting } = chooseProductsHome(
    servers.map((id) => {
      const capabilities = capabilitiesOf(get, id);
      return {
        id,
        keepsProducts: capabilities === null ? null : capabilities.moorageProducts === true,
      };
    }),
    null,
    get(rememberedHomeAtom),
  );
  return { home, waiting };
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
  if (list === null) return { products: NONE, loading: result._tag !== "Failure" };
  const exampleWork = capabilitiesOf(get, home)?.moorageExampleWork === true;
  const byExample = entriesCache.get(list) ?? new Map<boolean, ReadonlyArray<ProductEntry>>();
  entriesCache.set(list, byExample);
  const products = byExample.get(exampleWork) ?? productEntriesOf(list.products, exampleWork);
  byExample.set(exampleWork, products);
  const before = Option.getOrNull(get.self<MobileProducts>());
  return before?.products === products && !before.loading ? before : { products, loading: false };
});

// Kept while the app runs, so a server that is away for a moment does not hand the list to another.
appAtomRegistry.subscribe(
  homeAtom,
  ({ home }) => {
    if (home !== null && home !== appAtomRegistry.get(rememberedHomeAtom))
      appAtomRegistry.set(rememberedHomeAtom, home);
  },
  { immediate: true },
);

export const useProducts = () => useAtomValue(productsAtom);
