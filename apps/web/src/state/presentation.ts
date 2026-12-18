import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentConnectionPresentation,
  EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
} from "@t3tools/client-runtime/state/presentation";
import type {
  EnvironmentId,
  HostPressure,
  ServerConfig,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { shallow } from "zustand/shallow";

import { environmentCatalog } from "../connection/catalog";
import {
  environmentServerConfigsAtom,
  providersByEnvironmentIgnoringCheckedAtAtom,
  serverEnvironment,
} from "./server";
import { expectsPrimaryEnvironment } from "./shell";

const presentationConfigAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (config === null) return null;
    const { hostPressure: _hostPressure, ...presentation } = config;
    const previous = Option.getOrNull(get.self<Omit<ServerConfig, "hostPressure"> | null>());
    return previous !== null && shallow(previous, presentation) ? previous : presentation;
  }).pipe(Atom.withLabel(`web-environment-presentation-config:${environmentId}`)),
);

export const environmentPresentations = createEnvironmentPresentationAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  stateAtom: environmentCatalog.stateAtom,
  serverConfigValueAtom: presentationConfigAtom,
});

export const mcpFailuresByEnvironmentAtom = Atom.make((get) => {
  const presentations = get(environmentPresentations.presentationsAtom);
  return [...get(providersByEnvironmentIgnoringCheckedAtAtom)].flatMap(
    ([environmentId, providers]) => {
      const environment = presentations.get(environmentId);
      if (environment?.connection.phase !== "connected") return [];
      const settings = environment.serverConfig?.settings;
      if (!settings) return [];
      const failures = providers.flatMap((provider) =>
        !provider.enabled
          ? []
          : (provider.mcpStartupFailures ?? [])
              .filter(({ name }) => !isAgentMcpServerOff(settings, name))
              .map((failure) => ({
                ...failure,
                instanceId: provider.instanceId,
                provider: provider.displayName ?? provider.driver,
              })),
      );
      if (!failures.length) return [];
      return [{ environmentId, label: environment.entry.target.label, failures }];
    },
  );
}).pipe(Atom.withLabel("web-mcp-startup-failures"));

export const hasMcpFailuresAtom = Atom.make((get) => get(mcpFailuresByEnvironmentAtom).length > 0);

// Host telemetry replaces the config on every sample. Only pressure widgets read the samples.
export const environmentHostPressureAtom = Atom.make((get) => {
  const next = new Map<EnvironmentId, HostPressure>();
  for (const [environmentId, config] of get(environmentServerConfigsAtom)) {
    if (config.hostPressure !== undefined) next.set(environmentId, config.hostPressure);
  }
  const previous = Option.getOrNull(get.self<ReadonlyMap<EnvironmentId, HostPressure>>());
  return previous !== null && shallow(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-environment-host-pressure"));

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

const EMPTY_ENVIRONMENT_CONNECTION_ATOM = Atom.make<EnvironmentConnectionPresentation | null>(
  null,
).pipe(Atom.withLabel("web-environment-connection:empty"));

const EMPTY_USAGE_LIMIT_SOURCES_ATOM = Atom.make<UsageLimitSourceSnapshots>([]).pipe(
  Atom.withLabel("web-usage-limit-sources:empty"),
);

export function useUsageLimitSources(environmentId: EnvironmentId | undefined) {
  return useAtomValue(
    environmentId === undefined
      ? EMPTY_USAGE_LIMIT_SOURCES_ATOM
      : environmentPresentations.usageLimitSourcesAtom(environmentId),
  );
}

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

export function useEnvironmentConnection(environmentId: EnvironmentId | null) {
  const isReady = useAtomValue(environmentCatalog.catalogValueAtom, (catalog) => catalog.isReady);
  const connection = useAtomValue(
    environmentId === null
      ? EMPTY_ENVIRONMENT_CONNECTION_ATOM
      : environmentPresentations.connectionAtom(environmentId),
  );
  return { isReady, connection };
}
