import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

export interface NamedEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly displayUrl: string | null;
}

export function settingsScopeEnvironmentAddress(environment: NamedEnvironment) {
  if (!environment.displayUrl) return environment.environmentId;
  try {
    return new URL(environment.displayUrl).host || environment.displayUrl;
  } catch {
    return environment.displayUrl;
  }
}

export function settingsScopeEnvironmentLabels(
  environment: NamedEnvironment,
  environments: readonly NamedEnvironment[],
) {
  const duplicates = environments.filter(
    (other) =>
      other.environmentId !== environment.environmentId && other.label === environment.label,
  );
  const address = settingsScopeEnvironmentAddress(environment);
  const secondary = duplicates.some((other) => other.displayUrl === environment.displayUrl)
    ? environment.environmentId
    : duplicates.some((other) => settingsScopeEnvironmentAddress(other) === address)
      ? environment.displayUrl || environment.environmentId
      : address;
  return {
    primary: environment.label,
    secondary: duplicates.length ? secondary : "",
  };
}

export function settingsScopeEnvironmentLabel(
  environment: NamedEnvironment,
  environments: readonly NamedEnvironment[],
) {
  const { primary, secondary } = settingsScopeEnvironmentLabels(environment, environments);
  return secondary ? `${primary} · ${secondary}` : primary;
}
