import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  DeviceEasAccount,
  DeviceEasAccountInput,
  DeviceHostSummary,
  DeviceSimlockIdentity,
  DeviceSimlockIdentityInput,
  SshDeviceHostConfig,
} from "@t3tools/contracts/device";
import { type M, msg } from "gt-i18n";

import { thrownErrorMessage } from "../errors/index.ts";
import { deviceTokenEntry, type DeviceSourceSave, sshHostFromForm } from "./form.ts";
import { DEVICE_PLATFORM_LABELS } from "./rows.ts";

/** What trying a source from one environment found, in a few words. */
export type DeviceSourceTest =
  | { readonly status: "pending" }
  | { readonly status: "passed"; readonly text: string }
  | { readonly status: "failed"; readonly reason: string };

/** The requests a test makes; each rejects with why it failed. */
export interface DeviceSourceProbes {
  readonly testHost: (
    environmentId: EnvironmentId,
    host: SshDeviceHostConfig,
  ) => Promise<DeviceHostSummary>;
  readonly easAccount: (
    environmentId: EnvironmentId,
    input: DeviceEasAccountInput,
  ) => Promise<DeviceEasAccount>;
  readonly simlockIdentity: (
    environmentId: EnvironmentId,
    input: DeviceSimlockIdentityInput,
  ) => Promise<DeviceSimlockIdentity>;
}

export const availablePlatformsLabel = (platforms: DeviceHostSummary["platforms"]): string | null =>
  platforms
    .filter(({ available }) => available)
    .map(({ platform }) => DEVICE_PLATFORM_LABELS[platform])
    .join(", ") || null;

/**
 * Tries what the form says before it is saved: an SSH host and a Simlock pool from every
 * environment, and the Expo account once, from `accountEnvironmentId`. Resolves the Expo projects
 * that account can bill, for a source that has them.
 */
export async function testDeviceSource(
  input: DeviceSourceSave & {
    readonly accountEnvironmentId: EnvironmentId | null;
    readonly probes: DeviceSourceProbes;
    readonly report: (environmentId: EnvironmentId, result: DeviceSourceTest) => void;
  },
  resolve: M,
): Promise<DeviceEasAccount["apps"] | undefined> {
  const { original, form, isNew, probes, report } = input;
  const members = input.members.filter(
    (member) => !input.only || input.only.has(member.environmentId),
  );
  const run = async (environmentId: EnvironmentId, probe: () => Promise<string>) => {
    report(environmentId, { status: "pending" });
    try {
      report(environmentId, { status: "passed", text: await probe() });
    } catch (error) {
      report(environmentId, {
        status: "failed",
        reason:
          error instanceof Error
            ? (thrownErrorMessage(error, resolve) ?? error.message)
            : String(error),
      });
    }
  };
  const unreadableToken = (environmentId: EnvironmentId) =>
    report(environmentId, {
      status: "failed",
      reason: resolve(msg("Enter a valid secret reference.")),
    });
  switch (original.kind) {
    case "ssh": {
      const host = sshHostFromForm(original, form.fields);
      if (host === null) return undefined;
      await Promise.all(
        members.map(({ environmentId }) =>
          run(environmentId, async () => {
            const summary = await probes.testHost(environmentId, host);
            return summary.kind === "local"
              ? resolve(msg("Already available locally"))
              : (availablePlatformsLabel(summary.platforms) ?? resolve(msg("Connected")));
          }),
        ),
      );
      return undefined;
    }
    case "eas": {
      const environmentId = input.accountEnvironmentId;
      if (environmentId === null) return undefined;
      const entry = deviceTokenEntry(
        form.tokens.get(""),
        original.accessToken,
        input.sourcesOf(""),
      );
      if (!entry) {
        unreadableToken(environmentId);
        return undefined;
      }
      let apps: DeviceEasAccount["apps"] | undefined;
      await run(environmentId, async () => {
        const account = await probes.easAccount(environmentId, {
          ...(entry.kind === "saved" && !isNew ? { hostId: original.id } : {}),
          // A cleared token is sent as empty, so the check does not fall back to the saved one
          // that saving is about to drop.
          ...(entry.kind === "new"
            ? { accessToken: entry.value }
            : entry.kind === "cleared"
              ? { accessToken: "" }
              : {}),
        });
        apps = account.apps;
        return resolve(msg`Signed in as ${{ account: account.signedInAs }}`);
      });
      return apps;
    }
    case "simlock": {
      const gatewayUrl = form.fields.gatewayUrl?.trim() ?? "";
      await Promise.all(
        members
          .filter((member) => !member.simlockLocked)
          .map(({ environmentId, settings }) => {
            const saved =
              settings?.simlockDeviceHosts.find((host) => host.id === original.id)?.agentToken ??
              "";
            const entry = deviceTokenEntry(
              form.tokens.get(environmentId),
              saved,
              input.sourcesOf(environmentId),
            );
            if (!entry) return unreadableToken(environmentId);
            return run(environmentId, async () => {
              const identity = await probes.simlockIdentity(environmentId, {
                gatewayUrl,
                ...(entry.kind === "new"
                  ? { agentToken: entry.value }
                  : entry.kind === "saved" && !isNew
                    ? { hostId: original.id }
                    : {}),
              });
              return resolve(msg`Signed in as ${{ account: identity.signedInAs }}`);
            });
          }),
      );
      return undefined;
    }
  }
}
