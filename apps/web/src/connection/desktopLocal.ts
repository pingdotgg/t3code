import type { ConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type DesktopBridge,
  type DesktopEnvironmentBootstrap,
} from "@t3tools/contracts/ipc";

const DESKTOP_LOCAL_CONNECTION_ID_PREFIX = "local:";

export function desktopLocalConnectionId(backendId: string): string {
  return `${DESKTOP_LOCAL_CONNECTION_ID_PREFIX}${backendId}`;
}

export function isDesktopLocalConnectionTarget(
  target: ConnectionTarget,
): target is Extract<ConnectionTarget, { readonly _tag: "BearerConnectionTarget" }> {
  return (
    target._tag === "BearerConnectionTarget" &&
    target.connectionId.startsWith(DESKTOP_LOCAL_CONNECTION_ID_PREFIX)
  );
}

export function desktopLocalBackendId(target: ConnectionTarget): string | null {
  return isDesktopLocalConnectionTarget(target)
    ? target.connectionId.slice(DESKTOP_LOCAL_CONNECTION_ID_PREFIX.length)
    : null;
}

export function isDesktopWslTarget(target: ConnectionTarget | undefined): boolean {
  return target !== undefined && (desktopLocalBackendId(target)?.startsWith("wsl:") ?? false);
}

export type DesktopBootstrapsRead =
  | {
      readonly _tag: "Success";
      readonly primary: DesktopEnvironmentBootstrap | null;
      readonly secondaries: ReadonlyArray<DesktopEnvironmentBootstrap>;
    }
  | {
      readonly _tag: "Failure";
      readonly cause: unknown;
    };

/** Empty reads clear the snapshot; failed reads retain platform registrations. */
export function createDesktopBootstrapsReader(
  resolveBridge: () => Pick<DesktopBridge, "getLocalEnvironmentBootstraps"> | undefined,
) {
  let snapshot: ReadonlyArray<DesktopEnvironmentBootstrap> = [];

  const readResult = (): DesktopBootstrapsRead => {
    try {
      const bridge = resolveBridge();
      const bootstraps = bridge === undefined ? [] : bridge.getLocalEnvironmentBootstraps();
      const primary = bootstraps.find((entry) => entry.id === PRIMARY_LOCAL_ENVIRONMENT_ID) ?? null;
      const next = bootstraps.filter((entry) => entry.id !== PRIMARY_LOCAL_ENVIRONMENT_ID);
      if (
        next.length !== snapshot.length ||
        next.some((entry, index) => {
          const previous = snapshot[index];
          return (
            previous === undefined ||
            entry.id !== previous.id ||
            entry.label !== previous.label ||
            entry.runningDistro !== previous.runningDistro ||
            entry.httpBaseUrl !== previous.httpBaseUrl ||
            entry.wsBaseUrl !== previous.wsBaseUrl ||
            entry.bootstrapToken !== previous.bootstrapToken
          );
        })
      ) {
        snapshot = next;
      }
      return { _tag: "Success", primary, secondaries: snapshot };
    } catch (cause) {
      return { _tag: "Failure", cause };
    }
  };

  return {
    readResult,
    readSecondarySnapshot: () => {
      readResult();
      return snapshot;
    },
  };
}

export const {
  readResult: readDesktopBootstrapsResult,
  readSecondarySnapshot: readDesktopSecondaryBootstraps,
} = createDesktopBootstrapsReader(() => window.desktopBridge);
