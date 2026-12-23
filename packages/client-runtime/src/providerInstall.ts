import type { ProviderInstallState, ServerProvider } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { providerClients } from "./providerClients.ts";
import { isProviderCheckPending } from "./state/providerInstanceDisplay.ts";

export const isProviderInstallActive = (
  installation: Pick<ProviderInstallState, "phase"> | null | undefined,
): boolean =>
  installation?.phase === "downloading" ||
  installation?.phase === "extracting" ||
  installation?.phase === "verifying";

const inMegabytes = (bytes: number, format: Intl.NumberFormat) => format.format(bytes / 1_000_000);

/** What a running install is doing, or null when none runs. */
export function providerInstallProgress(
  installation: ProviderInstallState | null,
  name: string,
  format: Intl.NumberFormat,
): string | null {
  switch (installation?.phase) {
    case "downloading":
      return installation.totalBytes === null
        ? msg("Downloading {downloaded} MB.", {
            downloaded: inMegabytes(installation.downloadedBytes, format),
          })
        : msg("Downloading {downloaded} MB of {total} MB.", {
            downloaded: inMegabytes(installation.downloadedBytes, format),
            total: inMegabytes(installation.totalBytes, format),
          });
    case "extracting":
      return msg("Extracting {name}.", { name });
    case "verifying":
      return msg("Checking {name}.", { name });
    default:
      return null;
  }
}

/** Whether signing in waits for the provider's program, which AgentVela can install there. */
export const providerNeedsInstall = (
  provider: Pick<ServerProvider, "enabled" | "installed" | "setup">,
): boolean => provider.enabled && !provider.installed && provider.setup?.canInstall === true;

export type ProviderInstallStep =
  | { readonly kind: "checking"; readonly status: string }
  | {
      readonly kind: "running";
      readonly status: string;
      readonly percent: number | null;
      readonly operationId: string | null;
    }
  | {
      readonly kind: "offer";
      readonly retry: boolean;
      /** Names the machine it downloads onto, before it starts. */
      readonly note: string;
      readonly problem: string | null;
    };

/** The install a sign-in needs first, from what the environment reports. Null when it needs none. */
export function providerInstallStep(
  provider: ServerProvider,
  installation: ProviderInstallState | null,
  environment: string,
  /** `checkedAt` of the provider while the install ran, or null if none was seen running. */
  checkedDuringInstall: string | null,
  format: Intl.NumberFormat,
  resolve: MFunctionType = mFallback,
): ProviderInstallStep | null {
  if (!providerNeedsInstall(provider)) return null;
  const name = providerClients.get(provider.driver)?.label ?? String(provider.driver);
  const progress = providerInstallProgress(installation, name, format);
  if (installation !== null && progress !== null) {
    const { phase, downloadedBytes, totalBytes, operationId } = installation;
    return {
      kind: "running",
      status: resolve(progress),
      percent:
        phase === "downloading" && totalBytes !== null && totalBytes > 0
          ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
          : null,
      operationId,
    };
  }
  // The environment looks at the provider again by itself once an install is done. If that finds
  // nothing, or the program was removed since, it is offered again.
  if (
    installation === null ||
    (installation.phase === "succeeded" && provider.checkedAt === checkedDuringInstall) ||
    isProviderCheckPending(provider)
  ) {
    return { kind: "checking", status: resolve(msg("Checking {name}.", { name })) };
  }
  return {
    kind: "offer",
    retry: installation.phase === "failed" || installation.phase === "cancelled",
    note: resolve(
      installation.totalBytes === null
        ? msg(
            "{name} isn't installed on {environment}. Installing downloads it onto that machine.",
            { name, environment },
          )
        : msg(
            "{name} isn't installed on {environment}. Installing downloads {size} MB onto that machine.",
            { name, environment, size: Math.ceil(installation.totalBytes / 1_000_000) },
          ),
    ),
    problem: installation.phase === "failed" ? installation.message : null,
  };
}
