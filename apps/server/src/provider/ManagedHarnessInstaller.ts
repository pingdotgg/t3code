import type { ProviderDriverKind, ProviderInstallState } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

export interface ManagedHarnessInstallError {
  readonly operation: string;
  readonly detail: string;
}

export interface ManagedHarnessStartOptions {
  readonly version?: string | undefined;
}

export interface ManagedHarnessInstaller {
  readonly driver: ProviderDriverKind;
  readonly managedDirectory: string;
  readonly state: Effect.Effect<ProviderInstallState>;
  readonly changes: Stream.Stream<ProviderInstallState>;
  readonly start: (
    options?: ManagedHarnessStartOptions,
  ) => Effect.Effect<ProviderInstallState, ManagedHarnessInstallError>;
  readonly cancel: (
    operationId: string,
  ) => Effect.Effect<ProviderInstallState, ManagedHarnessInstallError>;
  readonly checkForUpdate: (options?: { readonly force?: boolean }) => Effect.Effect<void>;
  readonly remove: (
    protectedBinaryPaths?: ReadonlyArray<string>,
  ) => Effect.Effect<void, ManagedHarnessInstallError>;
  /** Whether this installer supports installing/pinning an arbitrary version. Defaults to true. */
  readonly supportsVersionPinning?: boolean | undefined;
  /** Default binary name that still counts as managed when set on an instance config. */
  readonly defaultBinaryName?: string | undefined;
  /** Returns a user-facing error message if the instance config disallows managed installs. */
  readonly validateManagedConfig?: (config: unknown) => string | null;
  /** Whether enabled managed instances should refresh models when an install completes. */
  readonly refreshModelsOnInstall?: boolean | undefined;
}

/**
 * Optional additional installers merged into `ProviderInstallation`'s driver registry.
 * New managed harness installers (e.g. OpenCodeInstallation) plug in with one line by
 * providing or extending this list alongside the built-in installers.
 */
export class ManagedHarnessExtraInstallers extends Context.Reference<
  ReadonlyArray<ManagedHarnessInstaller>
>("t3/provider/ManagedHarnessExtraInstallers", {
  defaultValue: () => [],
}) {}

export function buildManagedHarnessInstallerMap(
  installers: ReadonlyArray<ManagedHarnessInstaller>,
): ReadonlyMap<ProviderDriverKind, ManagedHarnessInstaller> {
  const registry = new Map<ProviderDriverKind, ManagedHarnessInstaller>();
  for (const installer of installers) {
    registry.set(installer.driver, installer);
  }
  return registry;
}
