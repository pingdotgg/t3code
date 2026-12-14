// oxlint-disable effecttsgo/global-timers -- Electron CDP callbacks run outside the Effect runtime.
// Electron captures cannot be cancelled when the caller times out or its paint probe fails.
const pendingNativeCaptures = new WeakMap<
  Electron.WebContents,
  { promise: Promise<Electron.NativeImage>; nudge: boolean }
>();

const activeScreenshots = new WeakSet<Electron.WebContents>();

export const hasPendingGuestCapture = (webContents: Electron.WebContents) =>
  pendingNativeCaptures.has(webContents) || activeScreenshots.has(webContents);

const captureNativeCopy = (webContents: Electron.WebContents, stayHidden: boolean) => {
  if (pendingNativeCaptures.has(webContents))
    throw new Error(
      "A native capture is still in progress on this guest. Try again after it settles.",
    );
  const capture = webContents.capturePage(undefined, { stayHidden });
  const pending = { promise: capture, nudge: !stayHidden };
  pendingNativeCaptures.set(webContents, pending);
  const settled = () => {
    if (pendingNativeCaptures.get(webContents) === pending)
      pendingNativeCaptures.delete(webContents);
  };
  void capture.then(settled, settled);
  return capture;
};

export const captureNativePage = (webContents: Electron.WebContents, stayHidden = true) => {
  if (hasPendingGuestCapture(webContents))
    throw new Error(
      "A native capture is still in progress on this guest. Try again after it settles.",
    );
  return captureNativeCopy(webContents, stayHidden);
};

const waitForNudge = async (webContents: Electron.WebContents) => {
  const pending = pendingNativeCaptures.get(webContents);
  if (!pending) return;
  if (!pending.nudge)
    throw new Error(
      "A native capture is still in progress on this guest. Try again after it settles.",
    );
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pending.promise.catch(() => undefined),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error("The native paint nudge timed out.")), 2500);
      }),
    ]);
  } finally {
    clearTimeout(deadline);
  }
};

/** Native capture remains available when an occluded guest's CDP capture stops. */
export const captureGuestPage = async (
  webContents: Electron.WebContents,
  debuggee: Electron.Debugger,
  params: Record<string, unknown>,
): Promise<unknown> => {
  if (activeScreenshots.has(webContents))
    throw new Error(
      "A native capture is still in progress on this guest. Try again after it settles.",
    );
  const format = params["format"] ?? "png";
  if (
    Object.keys(params).some(
      (key) =>
        !["format", "quality", "optimizeForSpeed", "captureBeyondViewport", "fromSurface"].includes(
          key,
        ),
    ) ||
    params["clip"] !== undefined ||
    params["captureBeyondViewport"] === true ||
    params["fromSurface"] === false ||
    (format !== "png" && format !== "jpeg")
  ) {
    await waitForNudge(webContents);
    return debuggee.sendCommand("Page.captureScreenshot", params);
  }
  activeScreenshots.add(webContents);
  try {
    await waitForNudge(webContents);
    return await captureGuestSequence(webContents, debuggee, params, format);
  } finally {
    activeScreenshots.delete(webContents);
  }
};

const captureGuestSequence = async (
  webContents: Electron.WebContents,
  debuggee: Electron.Debugger,
  params: Record<string, unknown>,
  format: "png" | "jpeg",
): Promise<unknown> => {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const paint = async () => {
      const { frameTree } = (await debuggee.sendCommand("Page.getFrameTree")) as {
        frameTree?: { frame?: { id?: string } };
      };
      if (!frameTree?.frame?.id) throw new Error("The screenshot paint frame is unavailable.");
      const { executionContextId } = (await debuggee.sendCommand("Page.createIsolatedWorld", {
        frameId: frameTree.frame.id,
        worldName: "t3-preview-guest-capture",
      })) as { executionContextId?: number };
      if (typeof executionContextId !== "number")
        throw new Error("The screenshot paint context is unavailable.");
      const response = (await debuggee.sendCommand("Runtime.evaluate", {
        expression:
          "new Promise(resolve => { let frame; const timer = setTimeout(() => { cancelAnimationFrame(frame); resolve(false); }, 2000); frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => { clearTimeout(timer); resolve(true); }); }); })",
        contextId: executionContextId,
        awaitPromise: true,
        returnByValue: true,
      })) as { result?: { value?: unknown }; exceptionDetails?: unknown };
      if (response.exceptionDetails || response.result?.value !== true)
        throw new Error("The screenshot paint boundary was not confirmed.");
    };
    // A native warmup wakes suspended guests; its pixels can predate the last DOM change.
    await Promise.race([
      Promise.all([paint(), captureNativeCopy(webContents, true)]),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(
          () => reject(new Error("The screenshot paint boundary timed out.")),
          2500,
        );
      }),
    ]);
  } finally {
    clearTimeout(deadline);
  }
  const image = await captureNativeCopy(webContents, true);
  const data =
    format === "jpeg"
      ? image.toJPEG(typeof params["quality"] === "number" ? params["quality"] : 80)
      : image.toPNG();
  return { data: data.toString("base64") };
};
