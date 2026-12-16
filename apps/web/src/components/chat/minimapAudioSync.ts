import * as Schema from "effect/Schema";
import { getMessages, msg } from "gt-react";
import { useSyncExternalStore } from "react";
import { isElectron } from "~/env";
import {
  readLocalStorageValue,
  useLocalStorage,
  writeLocalStorageValue,
} from "~/hooks/useLocalStorage";
import { toastManager } from "../ui/toast";

// System output can include private calls. Permission belongs to this device only.
const key = "t3code.minimapSystemAudio";
// When storage rejects a write, the choice still applies until reload. The next toggle retries.
let unsaved: boolean | undefined;
const unsavedListeners = new Set<() => void>();
const subscribeUnsaved = (listener: () => void) => {
  unsavedListeners.add(listener);
  return () => void unsavedListeners.delete(listener);
};
const isSyncEnabled = () => unsaved ?? readLocalStorageValue(key, isElectron, Schema.Boolean);

function setMinimapAudioSync(enabled: boolean) {
  writeLocalStorageValue(key, enabled, isElectron, Schema.Boolean);
  unsaved =
    readLocalStorageValue(key, isElectron, Schema.Boolean) === enabled ? undefined : enabled;
  for (const listener of unsavedListeners) listener();
  if (!enabled && session && !session.requesting) session.controller.abort();
}

export function useMinimapAudioSync() {
  const [stored] = useLocalStorage(key, isElectron, Schema.Boolean);
  const pending = useSyncExternalStore(subscribeUnsaved, () => unsaved);
  return [pending ?? stored, setMinimapAudioSync] as const;
}

// Short grace window for minimap remounts on thread switches or pop-out focus hops;
// longer wait (bounded by tab hide) when a grant lands while a permission dialog still has focus.
const RELEASE_GRACE_MS = 1_000;
const PENDING_REFOCUS_MS = 60_000;

// The main window, linked threads and pop-outs share one renderer and one audio stream.
const rails = new Set<HTMLElement>();
// Mounted, visible rails paused only by window blur (e.g. a permission dialog or portal picker).
const blurredRails = new Set<HTMLElement>();
interface Session {
  controller: AbortController;
  requesting: boolean;
  ownerDoc: Document | undefined;
  cancelRelease: (() => void) | undefined;
}
let session: Session | undefined;

function cancelRelease(current: Session) {
  current.cancelRelease?.();
  current.cancelRelease = undefined;
}

function scheduleRelease(current: Session, delayMs: number) {
  if (current.cancelRelease || current.controller.signal.aborted) return;
  const abortIfIdle = () => {
    cancelRelease(current);
    if (rails.size === 0) current.controller.abort();
  };
  if (delayMs > RELEASE_GRACE_MS && current.ownerDoc) {
    const ownerDoc = current.ownerDoc;
    if (ownerDoc.visibilityState === "hidden") {
      current.controller.abort();
      return;
    }
    const onVisibilityChange = () => {
      if (ownerDoc.visibilityState === "hidden") abortIfIdle();
    };
    ownerDoc.addEventListener("visibilitychange", onVisibilityChange);
    const timer = setTimeout(abortIfIdle, delayMs);
    current.cancelRelease = () => {
      clearTimeout(timer);
      ownerDoc.removeEventListener("visibilitychange", onVisibilityChange);
    };
    return;
  }
  const timer = setTimeout(abortIfIdle, delayMs);
  current.cancelRelease = () => clearTimeout(timer);
}

// Compare each band to its recent energy so drums and quieter transients both register.
// Never connect to the destination: the system is already playing this audio.
function observeBeats(context: AudioContext, stream: MediaStream) {
  const analyser = context.createAnalyser();
  analyser.fftSize = 2048;
  analyser.smoothingTimeConstant = 0;
  context.createMediaStreamSource(stream).connect(analyser);
  const bins = new Float32Array(analyser.frequencyBinCount);
  const edges = [35, 135, 300, 750, 1800, 4200, 10500].map((hz) =>
    Math.max(1, Math.min(bins.length, Math.round((hz * analyser.fftSize) / context.sampleRate))),
  );
  const bands = edges
    .slice(1)
    .map((end, i) => ({ start: edges[i] ?? 1, end, peak: 0, mean: 0, level: 0 }));
  const timer = setInterval(() => {
    if (rails.size === 0) return;
    analyser.getFloatFrequencyData(bins);
    for (const band of bands) {
      let power = 0;
      for (let bin = band.start; bin < band.end; bin++)
        power += 10 ** ((bins[bin] ?? -Infinity) / 10);
      const energy = Math.sqrt(power);
      band.peak = Math.max(0.003, band.peak * 0.985, energy);
      const attack = Math.max(0, energy - band.mean) / band.peak;
      band.mean += (energy - band.mean) * 0.13;
      band.level = Math.max(
        band.level * 0.74,
        Math.min(1, attack * 1.6 + (0.23 * energy) / band.peak),
      );
    }
    for (const rail of rails) {
      if (rail.matches(":hover, :focus-within")) continue;
      rail.toggleAttribute("data-system-audio", true);
      bands.forEach(({ level }, i) => {
        const pulse = Math.max(
          level,
          (bands[0]?.level ?? 0) * 0.34,
          (bands[i - 1]?.level ?? 0) * 0.5,
          (bands[i + 1]?.level ?? 0) * 0.5,
        );
        rail.style.setProperty(`--beat-${i}`, (0.333 + 0.54 * pulse).toFixed(2));
      });
    }
  }, 40);
  return () => clearInterval(timer);
}

async function syncSystemAudio(current: Session, stop: () => void) {
  const { signal } = current.controller;
  // Electron requires a desktop video track alongside loopback audio. Never request a
  // microphone or a camera. Drop video before inspecting or processing the stream.
  const desktop = { chromeMediaSource: "desktop" };
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: desktop },
    video: { mandatory: { ...desktop, maxFrameRate: 1 } },
  } as MediaStreamConstraints);
  for (const video of stream.getVideoTracks()) video.stop();
  current.requesting = false;
  if (signal.aborted || !isSyncEnabled()) {
    for (const audio of stream.getAudioTracks()) audio.stop();
    current.controller.abort();
    return;
  }
  const [track] = stream.getAudioTracks();
  if (track?.label !== "System Audio" || track.readyState !== "live") {
    for (const audio of stream.getAudioTracks()) audio.stop();
    throw new Error("System audio unavailable");
  }
  signal.addEventListener("abort", () => track.stop(), { once: true });
  track.addEventListener("ended", stop, { signal });
  const context = new AudioContext();
  signal.addEventListener("abort", () => void context.close(), { once: true });
  if (rails.size === 0) {
    scheduleRelease(current, blurredRails.size > 0 ? PENDING_REFOCUS_MS : RELEASE_GRACE_MS);
  }
  await context.resume();
  if (signal.aborted) return;
  signal.addEventListener("abort", observeBeats(context, stream), { once: true });
}

export function setMinimapAudioActive(rail: HTMLElement, active: boolean, awaitingFocus = false) {
  if (!active) {
    const wasActive = rails.delete(rail);
    const wasBlurred = awaitingFocus ? false : blurredRails.delete(rail);
    if (awaitingFocus) blurredRails.add(rail);
    if (wasActive) {
      rail.removeAttribute("data-system-audio");
      for (let i = 0; i < 6; i++) rail.style.removeProperty(`--beat-${i}`);
    }
    if ((wasActive || wasBlurred) && rails.size === 0 && session && !session.requesting) {
      if (wasBlurred && blurredRails.size === 0) cancelRelease(session);
      scheduleRelease(session, RELEASE_GRACE_MS);
    }
    return;
  }
  blurredRails.delete(rail);
  rails.add(rail);
  if (session) {
    session.ownerDoc = rail.ownerDocument ?? session.ownerDoc;
    cancelRelease(session);
    return;
  }
  const controller = new AbortController();
  const current: Session = {
    controller,
    requesting: true,
    ownerDoc: rail.ownerDocument ?? (typeof document !== "undefined" ? document : undefined),
    cancelRelease: undefined,
  };
  session = current;
  const { signal } = controller;
  const fail = async () => {
    if (signal.aborted) return;
    controller.abort();
    // Turning sync off while the request was pending is not a failure.
    if (!isSyncEnabled()) return;
    // Don't keep requesting a denied permission every time the window gains focus.
    setMinimapAudioSync(false);
    toastManager.add({
      type: "error",
      title: (await getMessages())(
        msg("Could not start system audio sync. Check screen and system audio permissions."),
      ),
    });
  };
  // macOS can wait nearly a minute for the first system audio permission.
  const timeout = setTimeout(() => void fail(), 65_000);
  signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timeout);
      cancelRelease(current);
      if (session === current) session = undefined;
    },
    { once: true },
  );
  void syncSystemAudio(current, () => void fail()).then(() => clearTimeout(timeout), fail);
}
