import {
  readProviderPreparationSelection,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironment,
} from "@t3tools/contracts";
import type { ProviderPreparationDeclaration } from "@t3tools/plugin-api/provider-preparation";
import * as Predicate from "effect/Predicate";

export const availablePreparations = Symbol("availablePreparations");

export const preparationEnvironmentName = (name: string, platform: NodeJS.Platform) =>
  platform === "win32" ? name.toUpperCase() : name;

const unavailable = "The selected provider preparation is unavailable or incompatible.";
const invalid = {
  kind: "blocked",
  reason: "Choose a valid provider preparation or return to Direct.",
} as const;
const selectionPattern =
  /^([a-zA-Z][a-zA-Z0-9._-]*(?:\/[a-zA-Z][a-zA-Z0-9._-]*)+)(?:#([a-zA-Z0-9][a-zA-Z0-9._-]{0,127}))?$/;

export function preparationMarker(environment: ProviderInstanceEnvironment | undefined) {
  const value = readProviderPreparationSelection(environment);
  if (value === undefined) return { kind: "unselected" } as const;
  if (value === null) return invalid;
  const match = selectionPattern.exec(value);
  const pluginId = match?.[1];
  if (!pluginId || pluginId.length > 128) return invalid;
  return { kind: "selected", value, pluginId, presetId: match[2] } as const;
}

export function providerPreparationSelection<
  Binding extends { readonly declaration: ProviderPreparationDeclaration },
>(
  driver:
    | {
        readonly driverKind: ProviderInstanceConfig["driver"];
        readonly [availablePreparations]?: ReadonlyMap<string, Binding | undefined>;
      }
    | undefined,
  entry: ProviderInstanceConfig,
  platform: NodeJS.Platform,
  lockedFields: ReadonlyArray<string> = [],
) {
  const marker = preparationMarker(entry.environment);
  if (marker.kind !== "selected") return marker;

  const config = Predicate.isObject(entry.config) ? entry.config : {};
  if (entry.driver === "codex" && config.setupMode === "managed") {
    return {
      kind: "blocked",
      reason: "Provider preparation requires an unmanaged account.",
    } as const;
  }
  const binding = driver?.[availablePreparations]?.get(marker.value);
  if (binding === undefined) return { kind: "blocked", reason: unavailable } as const;

  const { declaration } = binding;
  const environmentNames = new Map(
    declaration.environmentNames.map((name) => [preparationEnvironmentName(name, platform), name]),
  );
  if (
    lockedFields.includes("environment") ||
    lockedFields.includes("config") ||
    lockedFields.some((field) =>
      field.startsWith("config.")
        ? declaration.configFields.includes(field.slice("config.".length))
        : field.startsWith("environment.") &&
          environmentNames.has(
            preparationEnvironmentName(field.slice("environment.".length), platform),
          ),
    )
  ) {
    return {
      kind: "blocked",
      reason: "Managed policy prevents using this provider preparation.",
    } as const;
  }

  if (
    entry.environment?.some(
      ({ name, sensitive, valueRedacted, value }) =>
        (sensitive || valueRedacted || typeof value !== "string") &&
        environmentNames.has(preparationEnvironmentName(name, platform)),
    )
  ) {
    return {
      kind: "blocked",
      reason: "An existing secret conflicts with this provider preparation.",
    } as const;
  }

  return { ...marker, binding, environmentNames } as const;
}
