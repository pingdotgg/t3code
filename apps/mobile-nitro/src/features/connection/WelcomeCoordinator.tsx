import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useState } from "react";

import { lazyComponent } from "../../ui/lazyComponent.tsx";
import { activeNavigationRouteAtom } from "../../navigation/rootNavigation.ts";
import { environmentCatalog } from "../../state/environmentCatalog.ts";

// Welcome, pairing, and the T3 Connect account it signs into load only for a device with no
// environments, so a paired launch does not evaluate them.
const WelcomePresenter = lazyComponent(
  () => import("./WelcomePresenter.tsx").then((module) => module.WelcomePresenter),
  { preload: false },
);

/** Whether Welcome may be needed: undefined until the first Chats render has a ready catalog. */
const welcomePossibleAtom = Atom.make((get) => {
  const route = get(activeNavigationRouteAtom).name;
  if (route === null) return undefined;
  if (route !== "Chats") return false;
  const catalog = get(environmentCatalog.catalogValueAtom);
  if (!catalog.isReady) return undefined;
  return catalog.entries.size === 0;
});

export function WelcomeCoordinator() {
  const possible = useAtomValue(welcomePossibleAtom);
  // Decided once per launch, like Welcome itself: pairing later must not unmount an open Welcome.
  const [decided, setDecided] = useState<boolean>();
  if (decided === undefined && possible !== undefined) setDecided(possible);
  return decided ? <WelcomePresenter /> : null;
}
