import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
} from "@t3tools/client-runtime/state/presentation";
import type { EnvironmentId, HostPressure, ServerConfig } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { serverEnvironment } from "./server";
import { expectsPrimaryEnvironment } from "./shell";

function sameConfigFields(left: ServerConfig, right: ServerConfig): boolean {
  const keys = Object.keys(right) as Array<keyof ServerConfig>;
  return (
    keys.length === Object.keys(left).length &&
    keys.every((key) => key in left && left[key] === right[key])
  );
}

export function withoutHostPressure(
  config: ServerConfig | null,
  previous: ServerConfig | null,
): ServerConfig | null {
  if (config === null) return null;
  if (config.hostPressure === undefined) {
    return previous !== null && sameConfigFields(previous, config) ? previous : config;
  }
  const { hostPressure: _pressure, ...next } = config;
  return previous !== null && sameConfigFields(previous, next) ? previous : next;
}

// Host pressure pushes every few seconds under load; keeping it off the shared config atom
// prevents Sidebar, ChatView, and other config readers from re-rendering on every sample.
const serverConfigWithoutHostPressureAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const previous = Option.getOrNull(get.self<ServerConfig | null>());
    return withoutHostPressure(get(serverEnvironment.configValueAtom(environmentId)), previous);
  }).pipe(Atom.withLabel(`web-server-config-without-host-pressure:${environmentId}`)),
);

export const environmentHostPressureAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => get(serverEnvironment.configValueAtom(environmentId))?.hostPressure).pipe(
    Atom.withLabel(`web-environment-host-pressure:${environmentId}`),
  ),
);

export const environmentHostPressuresAtom = Atom.make((get) => {
  const next = new Map<EnvironmentId, HostPressure>();
  for (const environmentId of enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))) {
    const pressure = get(environmentHostPressureAtom(environmentId));
    if (pressure !== undefined) {
      next.set(environmentId, pressure);
    }
  }
  const previous = Option.getOrNull(get.self<ReadonlyMap<EnvironmentId, HostPressure>>());
  if (
    previous !== null &&
    previous.size === next.size &&
    [...previous].every(([key, value]) => next.get(key) === value)
  ) {
    return previous;
  }
  return next;
}).pipe(Atom.withLabel("web-environment-host-pressures"));

export const environmentPresentations = createEnvironmentPresentationAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  stateAtom: environmentCatalog.stateAtom,
  serverConfigValueAtom: serverConfigWithoutHostPressureAtom,
});

export const environmentSummaries = createEnvironmentSummaryAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  presentationAtom: environmentPresentations.presentationAtom,
});

const EMPTY_ENVIRONMENT_PRESENTATION_ATOM = Atom.make<EnvironmentPresentation | null>(null).pipe(
  Atom.withLabel("web-environment-presentation:empty"),
);

/** The catalog has loaded without a usable connection to the environment (as `enabledEnvironmentIds` counts them). */
export const environmentUnreachableAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    if (environmentId === null) return false;
    const catalog = get(environmentCatalog.catalogValueAtom);
    if (!catalog.isReady) return false;
    // The catalog is ready before primary discovery lands; until then it cannot prove absence.
    if (
      expectsPrimaryEnvironment() &&
      !Array.from(catalog.entries.values()).some(
        (entry) => entry.target._tag === "PrimaryConnectionTarget",
      )
    ) {
      return false;
    }
    const entry = catalog.entries.get(environmentId);
    return !entry?.enabled || entry.unsupportedReason !== undefined;
  }),
);

export function useEnvironmentPresentation(environmentId: EnvironmentId | null) {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const presentation = useAtomValue(
    environmentId === null
      ? EMPTY_ENVIRONMENT_PRESENTATION_ATOM
      : environmentPresentations.presentationAtom(environmentId),
  );
  return {
    isReady: catalog.isReady,
    presentation,
  };
}
