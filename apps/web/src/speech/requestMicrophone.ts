// CoreAudio can leave Chromium's macOS audio service retrying an input whose IO thread never
// starts, so getUserMedia waits until Chromium replaces the service (often 6–14+ seconds).
const STALLED_MICROPHONE_OPEN_MS = 4_000;

// Any open that overlaps a replacement shares it instead of killing the fresh service.
let recovery: { settledAt?: number; restarted: Promise<boolean> } | undefined;

function recoverAudioService(openedAt: number): Promise<boolean> {
  if (recovery && (recovery.settledAt === undefined || recovery.settledAt >= openedAt))
    return recovery.restarted;
  const current: NonNullable<typeof recovery> = { restarted: Promise.resolve(false) };
  current.restarted = (
    window.desktopBridge?.restartAudioService?.().catch(() => false) ?? Promise.resolve(false)
  ).then((restarted) => {
    // A skipped restart (e.g. while macOS asks for microphone access) must not satisfy later stalls.
    if (restarted) current.settledAt = Date.now();
    else if (recovery === current) recovery = undefined;
    return restarted;
  });
  recovery = current;
  return current.restarted;
}

export async function requestMicrophone(
  microphoneId: string,
  signal?: AbortSignal,
): Promise<MediaStream> {
  const desktop = window.desktopBridge;
  const platform = desktop?.getClientPlatform();
  const getUserMedia = (constraints: MediaStreamConstraints) =>
    platform === "darwin"
      ? openRecoveringStall(constraints, signal)
      : navigator.mediaDevices.getUserMedia(constraints);
  const constraints = { audio: microphoneId ? { deviceId: { exact: microphoneId } } : true };
  const open = async () => {
    let stream: MediaStream;
    try {
      stream = await getUserMedia(constraints);
    } catch (error) {
      const name = typeof error === "object" && error !== null && "name" in error ? error.name : "";
      if (!microphoneId || (name !== "OverconstrainedError" && name !== "NotFoundError"))
        throw error;
      signal?.throwIfAborted();
      stream = await getUserMedia({ audio: true });
    }
    if (signal?.aborted) {
      stream.getTracks().forEach((track) => track.stop());
      signal.throwIfAborted();
    }
    return stream;
  };
  try {
    return await open();
  } catch (error) {
    if (
      signal?.aborted ||
      !(error instanceof DOMException) ||
      (error.name !== "NotFoundError" && error.name !== "NotReadableError") ||
      platform !== "linux" ||
      !(await desktop?.restartAudioService?.().catch(() => false))
    )
      throw error;
    signal?.throwIfAborted();
    return open();
  }
}

async function openRecoveringStall(
  constraints: MediaStreamConstraints,
  signal: AbortSignal | undefined,
): Promise<MediaStream> {
  const openedAt = Date.now();
  const first = navigator.mediaDevices.getUserMedia(constraints);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<"stalled">((resolve) => {
    timer = setTimeout(() => resolve("stalled"), STALLED_MICROPHONE_OPEN_MS);
  });
  try {
    const result = await Promise.race([first, stalled]);
    if (result !== "stalled") return result;
  } finally {
    clearTimeout(timer);
  }
  if (signal?.aborted || !(await recoverAudioService(openedAt))) return first;
  // The stalled request may still resolve on the replaced service; release it instead of leaking the device.
  void first.then(
    (stream) => stream.getTracks().forEach((track) => track.stop()),
    () => undefined,
  );
  signal?.throwIfAborted();
  return navigator.mediaDevices.getUserMedia(constraints);
}
