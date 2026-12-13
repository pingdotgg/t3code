/** Select the native Wayland backend for graphical Linux hosts, preserving explicit opt-outs. */
export function cuaDriverHostOptions(
  binaryPath: string,
  hostBundleId: string,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
) {
  const wayland = platform === "linux" && Boolean(environment.WAYLAND_DISPLAY?.trim());
  return {
    binaryPath,
    hostBundleId,
    approveCapabilityManifest: false,
    approveSessionPolicy: false,
    dangerouslyBypassApprovals: false,
    inheritStderr: true,
    captureStderr: false,
    // Uncomposited Linux X11 renders Cua Driver's virtual cursor overlay as an opaque black blob.
    noOverlay: platform === "linux" && !wayland,
    environment: wayland
      ? [
          {
            name: "CUA_DRIVER_RS_ENABLE_WAYLAND",
            value: environment.CUA_DRIVER_RS_ENABLE_WAYLAND ?? "1",
          },
        ]
      : [],
  };
}

/**
 * Waits for any in-flight start/exit monitor to settle, stops the native host, and destroys its
 * UniFFI handle exactly once, calling `onReleased` even when `uniffiDestroy` throws.
 */
export async function releaseEmbeddedCuaHost(options: {
  readonly host: {
    readonly stop: () => Promise<unknown>;
    readonly uniffiDestroy: () => void;
  };
  readonly startPromise?: Promise<unknown> | undefined;
  readonly monitorPromise?: Promise<unknown> | undefined;
  readonly swallowDestroyError?: boolean | undefined;
  readonly onReleased: () => void;
}): Promise<void> {
  try {
    await options.startPromise;
  } catch {
    /* Failed starts still own a host. */
  }
  try {
    await options.host.stop();
  } catch {
    /* Destruction must still run. */
  }
  try {
    await options.monitorPromise;
  } catch {
    /* Cancellation ends the monitor. */
  }
  try {
    options.host.uniffiDestroy();
  } catch (error) {
    if (!options.swallowDestroyError) {
      throw error;
    }
  } finally {
    options.onReleased();
  }
}
