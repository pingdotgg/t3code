import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import { ServerInstallation, ServerSelfUpdateCapability } from "@t3tools/contracts/environment";
import { ServerUpdateRefusal } from "@t3tools/contracts/server";
import { refusedUpdateReason } from "@t3tools/client-runtime/state/server";
import * as UiAtom from "effect/ui/UiAtom";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";

import { storedAtom } from "../../lib/storage.ts";
import { serverIsBehind } from "./updateEverything.logic.ts";

// apps/web's versionSkew.ts: the version mismatches whose update notice was dismissed, under its
// key, so a notice dismissed in either app stays dismissed.
const VersionMismatchDismissals = Schema.Struct({ keys: Schema.Array(Schema.String) });
export const StoredVersionMismatchDismissals = UiAtom.share(
  storedAtom("t3code:version-mismatch-dismissals:v1", VersionMismatchDismissals, () => ({
    keys: [],
  })),
  { name: "StoredVersionMismatchDismissals", schema: VersionMismatchDismissals },
);

/**
 * Whether the notice's Update all is still running. The notice stays in the composer until it
 * reports how each machine went, though the machines it listed are already up to date.
 */
export const NoticeUpdatesRunning = UiAtom.share(Atom.make(false).pipe(Atom.keepAlive), {
  name: "NoticeUpdatesRunning",
  schema: Schema.Boolean,
});

/** apps/web's dismissedServerUpdateFailures: failed updates whose notice was closed this session. */
export const DismissedUpdateFailures = UiAtom.share(
  Atom.make<ReadonlyArray<string>>([]).pipe(Atom.keepAlive),
  { name: "DismissedUpdateFailures", schema: Schema.Array(Schema.String) },
);

/** apps/web's buildVersionMismatchDismissalKey. */
export const versionMismatchDismissalKey = (
  environmentId: EnvironmentId,
  clientVersion: string,
  serverVersion: string,
) => `${environmentId}:${clientVersion}:${serverVersion}`;

export const BannerUpdateState = Schema.Union([
  Schema.Struct({ status: Schema.Literal("idle") }),
  Schema.Struct({
    status: Schema.Literal("running"),
    stage: Schema.Literals(["downloading", "installing", "resuming"]),
    targetVersion: Schema.String,
  }),
  // `message` may be marked text; the view resolves it.
  Schema.Struct({
    status: Schema.Literal("failed"),
    targetVersion: Schema.String,
    message: Schema.String,
  }),
]);
export type BannerUpdateState = typeof BannerUpdateState.Type;

/** One machine as the auto-balance update notice reads it. */
export const BannerMachineInput = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  serverVersion: Schema.NullOr(Schema.String),
  selfUpdate: Schema.NullOr(ServerSelfUpdateCapability),
  installation: Schema.NullOr(ServerInstallation),
  desktopAppUpdate: Schema.Boolean,
  connected: Schema.Boolean,
  canMaintain: Schema.Boolean,
  managedPolicy: Schema.NullOr(ManagedPolicySummary),
  refusedUpdates: Schema.Array(ServerUpdateRefusal),
  state: BannerUpdateState,
});
export type BannerMachineInput = typeof BannerMachineInput.Type;

export const BannerMachine = Schema.Struct({
  ...BannerMachineInput.fields,
  targetVersion: Schema.String,
  /** Whether "Update all" can update it here; otherwise it needs a manual update. */
  remoteUpdate: Schema.Boolean,
  /** Why the server refuses `targetVersion` until it restarts; null when it may install. */
  refusal: Schema.NullOr(Schema.String),
  /** The persisted dismissal for an idle mismatch; null otherwise. */
  dismissKey: Schema.NullOr(Schema.String),
  /** What dismissing it this session records: the mismatch, or the failed update. */
  sessionKey: Schema.NullOr(Schema.String),
});
export type BannerMachine = typeof BannerMachine.Type;

/** A failed update, named so dismissing it does not hide a later failure. */
export const failedUpdateKey = (
  environmentId: EnvironmentId,
  state: Extract<BannerUpdateState, { status: "failed" }>,
) => `failed:${environmentId}:${state.targetVersion}:${state.message}`;

/**
 * apps/web's useAutoBalanceUpdateBanner machines: those of `environmentIds` with an update running,
 * a failed one not dismissed, or a server behind this client whose mismatch was not dismissed.
 */
export function autoBalanceUpdateMachines(
  machines: ReadonlyArray<BannerMachineInput>,
  environmentIds: ReadonlyArray<EnvironmentId>,
  clientVersion: string,
  dismissed: { readonly session: ReadonlyArray<string>; readonly stored: ReadonlyArray<string> },
): ReadonlyArray<BannerMachine> {
  const client = clientVersion.trim();
  return environmentIds.flatMap((environmentId): ReadonlyArray<BannerMachine> => {
    const machine = machines.find((entry) => entry.environmentId === environmentId);
    if (machine === undefined) return [];
    const server = machine.serverVersion?.trim() ?? "";
    const mismatch = server !== "" && serverIsBehind(server, client);
    const dismissKey = mismatch ? versionMismatchDismissalKey(environmentId, client, server) : null;
    const { state } = machine;
    const sessionKey =
      state.status === "failed" ? failedUpdateKey(environmentId, state) : dismissKey;
    const hidden =
      state.status === "idle"
        ? dismissKey === null ||
          dismissed.session.includes(dismissKey) ||
          dismissed.stored.includes(dismissKey)
        : state.status === "failed" &&
          sessionKey !== null &&
          dismissed.session.includes(sessionKey);
    if (hidden) return [];
    const targetVersion = state.status === "idle" ? client : state.targetVersion;
    return [
      {
        ...machine,
        targetVersion,
        refusal: refusedUpdateReason(machine, targetVersion),
        remoteUpdate:
          machine.selfUpdate !== null &&
          (machine.selfUpdate !== "desktop-managed" || machine.desktopAppUpdate),
        dismissKey,
        sessionKey,
      },
    ];
  });
}
