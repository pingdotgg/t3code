import {
  type EnvironmentId,
  type SandboxControlPlane,
  SandboxOperationError,
  type SandboxProfileSettingsInput,
  type SandboxRemoveInput,
  type SandboxSetProfileSettingInput,
  type SandboxSleepInput,
  type SandboxStatusInput,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { request, requestGuarded } from "../rpc/client.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcStreamCommand,
} from "./runtime.ts";

/** The Clerk JWT template an sbxctl control plane takes (aud "sbx", with the verified email). */
export const SANDBOX_CONTROL_PLANE_CLERK_TEMPLATE = "sbx";

/** A control plane address as a person typed it, or null when it is blank. */
export function normalizeSandboxControlPlaneUrl(url: string | null | undefined): string | null {
  const trimmed = url?.trim().replace(/\/+$/, "") ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Sandbox requests to one environment's server, which runs `sbx` itself or hands the request to
 * an sbxctl control plane. `controlPlane` resolves what a request carries to use the control
 * plane: undefined when none is set, and a rejection when one is set and nobody is signed in.
 */
export function createSandboxEnvironmentAtoms<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, ER>,
  options: {
    readonly controlPlane: () => Promise<SandboxControlPlane | undefined>;
  },
) {
  const statusRevisionAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.keepAlive, Atom.withLabel("sandbox:status-revision")),
  );
  // The next status read for these asks the provider instead of the server's cached list.
  const pendingForceRefresh = new Set<EnvironmentId>();

  const invalidateStatus = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    forceRefresh = false,
  ) => {
    if (forceRefresh) pendingForceRefresh.add(environmentId);
    registry.update(statusRevisionAtom(environmentId), (revision) => revision + 1);
  };

  const withControlPlane = <T extends object>(input: T) =>
    Effect.tryPromise({
      try: async (): Promise<T & { readonly controlPlane?: SandboxControlPlane }> => {
        const controlPlane = await options.controlPlane();
        return controlPlane ? { ...input, controlPlane } : input;
      },
      catch: (cause) =>
        new SandboxOperationError({
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });

  return {
    invalidateStatus,
    withControlPlane,
    status: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "sandbox:status",
      tag: WS_METHODS.sandboxStatus,
      staleTimeMs: 15_000,
      idleTtlMs: 2 * 60_000,
      refreshTrigger: ({ environmentId }) => statusRevisionAtom(environmentId),
      execute: (input: SandboxStatusInput) =>
        EnvironmentSupervisor.EnvironmentSupervisor.pipe(
          Effect.flatMap((supervisor) =>
            withControlPlane(
              pendingForceRefresh.delete(supervisor.target.environmentId)
                ? { ...input, refresh: true }
                : input,
            ),
          ),
          Effect.flatMap((payload) => request(WS_METHODS.sandboxStatus, payload)),
        ),
    }),
    sleep: createEnvironmentRpcCommand(runtime, {
      label: "sandbox:sleep",
      tag: WS_METHODS.sandboxSleep,
      execute: (input: SandboxSleepInput) =>
        withControlPlane(input).pipe(
          Effect.flatMap((payload) => requestGuarded(WS_METHODS.sandboxSleep, payload)),
        ),
      onSuccess: (target, registry) =>
        Effect.sync(() => invalidateStatus(registry, target.environmentId, true)),
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "sandbox:remove",
      tag: WS_METHODS.sandboxRemove,
      execute: (input: SandboxRemoveInput) =>
        withControlPlane(input).pipe(
          Effect.flatMap((payload) => requestGuarded(WS_METHODS.sandboxRemove, payload)),
        ),
      onSuccess: (target, registry) =>
        Effect.sync(() => invalidateStatus(registry, target.environmentId, true)),
    }),
    trustRepo: createEnvironmentRpcCommand(runtime, {
      label: "sandbox:trust-repo",
      tag: WS_METHODS.sandboxTrustRepo,
      onSuccess: (target, registry) =>
        Effect.sync(() => invalidateStatus(registry, target.environmentId, true)),
    }),
    syncSessions: createEnvironmentRpcCommand(runtime, {
      label: "sandbox:sync-sessions",
      tag: WS_METHODS.sandboxSyncSessions,
      onSuccess: (target, registry) =>
        Effect.sync(() => invalidateStatus(registry, target.environmentId)),
    }),
    searchSessions: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "sandbox:search-sessions",
      tag: WS_METHODS.sandboxSearchSessions,
      staleTimeMs: 15_000,
      idleTtlMs: 60_000,
    }),
    showSession: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "sandbox:show-session",
      tag: WS_METHODS.sandboxShowSession,
      staleTimeMs: 60_000,
      idleTtlMs: 2 * 60_000,
    }),
    /** A profile's settings as the control plane has them; fails without a control plane. */
    profileSettings: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "sandbox:profile-settings",
      tag: WS_METHODS.sandboxProfileSettings,
      staleTimeMs: 10_000,
      idleTtlMs: 60_000,
      // Read again after a change (setProfileSetting), as the profiles' status is.
      refreshTrigger: ({ environmentId }) => statusRevisionAtom(environmentId),
      execute: (input: SandboxProfileSettingsInput) =>
        withControlPlane(input).pipe(
          Effect.flatMap((payload) => request(WS_METHODS.sandboxProfileSettings, payload)),
        ),
    }),
    setProfileSetting: createEnvironmentRpcCommand(runtime, {
      label: "sandbox:set-profile-setting",
      tag: WS_METHODS.sandboxSetProfileSetting,
      execute: (input: SandboxSetProfileSettingInput) =>
        withControlPlane(input).pipe(
          Effect.flatMap((payload) => requestGuarded(WS_METHODS.sandboxSetProfileSetting, payload)),
        ),
      // The settings shown, and the profiles (a team change can move where they run), anew.
      onSuccess: (target, registry) =>
        Effect.sync(() => invalidateStatus(registry, target.environmentId, true)),
    }),
    ensure: createEnvironmentRpcStreamCommand(runtime, {
      label: "sandbox:ensure",
      tag: WS_METHODS.sandboxEnsure,
    }),
    buildBaseImage: createEnvironmentRpcStreamCommand(runtime, {
      label: "sandbox:build-base-image",
      tag: WS_METHODS.sandboxBuildBaseImage,
    }),
  };
}
