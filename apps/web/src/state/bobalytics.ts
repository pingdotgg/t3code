import { useAtomValue } from "@effect/atom-react";
import { ProviderDriverKind, type EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { environmentPresentations } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { providersByEnvironmentIgnoringCheckedAtAtom } from "./server";

export const BOB_DRIVER = ProviderDriverKind.make("bob");

export interface BobEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/** Connected environments with an enabled IBM Bob instance, the primary one first. */
export const bobEnvironmentsAtom = Atom.make((get) => {
  const presentations = get(environmentPresentations.presentationsAtom);
  const primaryEnvironmentId = get(primaryEnvironmentIdAtom);
  const next = [...get(providersByEnvironmentIgnoringCheckedAtAtom)]
    .flatMap(([environmentId, providers]): BobEnvironment[] => {
      const environment = presentations.get(environmentId);
      if (environment?.connection.phase !== "connected") return [];
      if (!providers.some((provider) => provider.enabled && provider.driver === BOB_DRIVER)) {
        return [];
      }
      return [{ environmentId, label: environment.entry.target.label }];
    })
    .toSorted(
      (a, b) =>
        Number(b.environmentId === primaryEnvironmentId) -
        Number(a.environmentId === primaryEnvironmentId),
    );
  const previous = Option.getOrNull(get.self<readonly BobEnvironment[]>());
  return previous !== null &&
    previous.length === next.length &&
    next.every(
      (environment, index) =>
        environment.environmentId === previous[index]?.environmentId &&
        environment.label === previous[index]?.label,
    )
    ? previous
    : next;
}).pipe(Atom.withLabel("web-bob-environments"));

const hasBobProviderAtom = Atom.make((get) => get(bobEnvironmentsAtom).length > 0).pipe(
  Atom.withLabel("web-has-bob-provider"),
);

/** Whether an environment that could still turn out to run Bob has yet to report its providers. */
export const bobEnvironmentsPendingAtom = Atom.make((get) => {
  if (!get(environmentCatalog.catalogValueAtom).isReady) return true;
  const providers = get(providersByEnvironmentIgnoringCheckedAtAtom);
  return [...get(environmentPresentations.presentationsAtom)].some(
    ([environmentId, environment]) =>
      environment.connection.phase === "connecting" ||
      (environment.connection.phase === "connected" && !providers.has(environmentId)),
  );
}).pipe(Atom.withLabel("web-bob-environments-pending"));

export function useHasBobProvider(): boolean {
  return useAtomValue(hasBobProviderAtom);
}
