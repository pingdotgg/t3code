import { hostHttpBaseUrl, type PreparedConnection } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts/ipc";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ProviderRuntimeModeLimit } from "@t3tools/contracts/server";

import { desktopLocalBackendId, isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isLoopbackHostname } from "~/environments/primary/target";

export type FolderDropTarget = "local" | "remote" | { readonly wslBackendId: string };

export function folderDropTarget(input: {
  localEnvironmentDisabled: boolean;
  environmentId: EnvironmentId;
  primaryEnvironmentId: EnvironmentId | null;
  hostEnvironmentId?: string | null;
  connection: Pick<PreparedConnection, "target" | "httpBaseUrl" | "addressHttpBaseUrl"> | null;
  isDesktopRenderer: boolean;
  primaryRunsInWsl: boolean;
  /**
   * False where a path would replace an upload that works. A saved loopback address can be a
   * forward to another machine, which does not share this disk.
   */
  trustSavedLoopback?: boolean;
}): FolderDropTarget {
  if (
    !input.localEnvironmentDisabled &&
    input.primaryEnvironmentId !== null &&
    input.environmentId === input.primaryEnvironmentId
  ) {
    return input.primaryRunsInWsl ? { wslBackendId: PRIMARY_LOCAL_ENVIRONMENT_ID } : "local";
  }
  if (!input.isDesktopRenderer) return "remote";
  if (input.connection !== null) {
    const backendId = desktopLocalBackendId(input.connection.target);
    if (backendId?.startsWith("wsl:")) return { wslBackendId: backendId };
  }
  if (input.hostEnvironmentId != null && input.environmentId === input.hostEnvironmentId) {
    return "local";
  }
  if (input.connection === null) return "remote";
  return input.trustSavedLoopback !== false && isSavedLoopbackConnection(input.connection)
    ? "local"
    : "remote";
}

// A direct saved connection to loopback shares the desktop's filesystem; SSH forwards do not.
function isSavedLoopbackConnection(
  connection: Pick<PreparedConnection, "target" | "httpBaseUrl" | "addressHttpBaseUrl">,
): boolean {
  const { target } = connection;
  if (target._tag !== "BearerConnectionTarget" || isDesktopLocalConnectionTarget(target)) {
    return false;
  }
  try {
    return isLoopbackHostname(new URL(hostHttpBaseUrl(connection)).hostname);
  } catch {
    return false;
  }
}

export function resolveLocalFilePath(
  file: File,
  getPathForFile: ((file: File) => string) | undefined,
): string | null {
  const path = getPathForFile?.(file);
  return typeof path === "string" && path.length > 0 ? path : null;
}

export function canFallbackLocalFileToPath(input: {
  readonly runtimeMode: RuntimeMode;
  readonly runtimeModeCeilingDenial: string | undefined;
  readonly runtimeModeLimits: ReadonlyArray<ProviderRuntimeModeLimit>;
  readonly canInsertComposerText: boolean;
  readonly target: FolderDropTarget;
}): boolean {
  return (
    input.target !== "remote" &&
    input.canInsertComposerText &&
    input.runtimeMode === "full-access" &&
    input.runtimeModeCeilingDenial === undefined &&
    !input.runtimeModeLimits.some((limit) => limit.mode === "full-access")
  );
}
