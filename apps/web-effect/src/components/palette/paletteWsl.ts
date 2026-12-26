import {
  type DesktopEnvironmentBootstrap,
  type DesktopWslState,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
} from "@t3tools/contracts/ipc";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { desktopBridge } from "../../lib/desktop.ts";

// apps/web's wslPaths: a folder the Windows picker returns from a WSL distro is a UNC path that
// only that distro's backend can open, at its Linux path.

interface WslCandidate {
  readonly environmentId: EnvironmentId;
  readonly backendId: string;
  readonly runningDistro: string | null;
}

const WSL_UNC_PREFIXES = ["\\\\wsl.localhost\\", "\\\\wsl$\\"] as const;
const WSL_DISTRO_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const WSL_DEFAULT_BACKEND_ID = "wsl:default";

export function parseWslUncPath(
  input: string,
): { readonly distro: string; readonly linuxPath: string } | null {
  // Trailing whitespace belongs to the picked folder's name; trimming it would name a sibling.
  const normalized = input.trimStart().replaceAll("/", "\\");
  const prefix = WSL_UNC_PREFIXES.find((candidate) =>
    normalized.toLowerCase().startsWith(candidate.toLowerCase()),
  );
  if (prefix === undefined) return null;
  const segments = normalized
    .slice(prefix.length)
    .split("\\")
    .filter((segment) => segment.length > 0);
  const distro = segments.shift();
  if (distro === undefined || !WSL_DISTRO_NAME_PATTERN.test(distro)) return null;
  return { distro, linuxPath: segments.length === 0 ? "/" : `/${segments.join("/")}` };
}

function configuredWslBackend(state: DesktopWslState | null) {
  if (state === null) return null;
  if (state.distro === null) return { backendId: WSL_DEFAULT_BACKEND_ID, runningDistro: null };
  const configured = state.distro.trim();
  if (configured.length === 0) return null;
  const installed = state.distros.find(
    (distro) => distro.name.toLowerCase() === configured.toLowerCase(),
  );
  const distro = installed?.name ?? configured;
  return { backendId: `wsl:${distro}`, runningDistro: distro };
}

const readBootstraps = (): ReadonlyArray<DesktopEnvironmentBootstrap> => {
  try {
    return desktopBridge?.getLocalEnvironmentBootstraps() ?? [];
  } catch {
    return [];
  }
};

const sameOrigin = (left: string, right: string) => {
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return left === right;
  }
};

/** The desktop pool backend an environment's saved address reaches, as apps/web's desktopLocalBackendId. */
export function desktopBackendIdOf(address: string | null): string | null {
  if (address === null) return null;
  const bootstrap = readBootstraps().find(
    (candidate) =>
      candidate.id !== PRIMARY_LOCAL_ENVIRONMENT_ID &&
      candidate.httpBaseUrl !== null &&
      sameOrigin(candidate.httpBaseUrl, address),
  );
  return bootstrap?.id ?? null;
}

/**
 * apps/web's resolveProjectPickerTarget: the pool backend the native picker opens in, so a WSL
 * backend's picker starts in its distro. Null leaves the picker on this computer.
 */
export function pickerTargetOf(input: {
  readonly backendId: string | null;
  readonly isPrimary: boolean;
  readonly wsl: DesktopWslState | null;
}): string | null {
  if (input.backendId !== null) return input.backendId;
  if (!input.isPrimary || !input.wsl?.enabled || !input.wsl.wslOnly) return null;
  return configuredWslBackend(input.wsl)?.backendId ?? null;
}

/**
 * apps/web's resolveWslProjectSelection over its desktop-local environments: the environment
 * whose distro holds `path`, and the path there. Null when no running backend is that distro.
 */
export function resolveWslFolder(input: {
  readonly path: string;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly address: string | null;
  }>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly wsl: DesktopWslState | null;
}): { readonly environmentId: EnvironmentId; readonly linuxPath: string } | null {
  const parsed = parseWslUncPath(input.path);
  if (parsed === null) return null;
  const bootstraps = readBootstraps();
  const candidates: Array<WslCandidate> = input.environments.flatMap((environment) => {
    const backendId = desktopBackendIdOf(environment.address);
    const bootstrap = bootstraps.find((candidate) => candidate.id === backendId);
    return backendId === null
      ? []
      : [
          {
            environmentId: environment.environmentId,
            backendId,
            runningDistro: bootstrap?.runningDistro ?? null,
          },
        ];
  });
  // apps/web's applyWslEnvironmentConfiguration: a WSL-only primary runs the configured distro.
  const configured = configuredWslBackend(input.wsl);
  if (
    configured !== null &&
    input.wsl?.enabled === true &&
    input.wsl.wslOnly &&
    input.primaryEnvironmentId !== null &&
    !candidates.some((candidate) => candidate.environmentId === input.primaryEnvironmentId)
  ) {
    const primaryDistro =
      bootstraps.find((candidate) => candidate.id === PRIMARY_LOCAL_ENVIRONMENT_ID)
        ?.runningDistro ?? null;
    candidates.push({
      environmentId: input.primaryEnvironmentId,
      backendId: configured.backendId,
      runningDistro: primaryDistro ?? configured.runningDistro,
    });
  }
  const match = candidates.find((candidate) => {
    if (!candidate.backendId.startsWith("wsl:")) return false;
    const backendDistro = candidate.backendId.slice("wsl:".length);
    const distro =
      candidate.runningDistro ??
      (backendDistro.length > 0 && backendDistro.toLowerCase() !== "default"
        ? backendDistro
        : null);
    return distro?.toLowerCase() === parsed.distro.toLowerCase();
  });
  return match === undefined
    ? null
    : { environmentId: match.environmentId, linuxPath: parsed.linuxPath };
}
