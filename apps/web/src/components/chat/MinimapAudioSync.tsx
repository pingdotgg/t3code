import { useGT } from "gt-react";
import { AudioLinesIcon, SquareIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { readLocalApi } from "~/localApi";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

// Compare each band to its recent energy so drums and quieter transients both register.
// Never connect to the destination: the system is already playing this audio.
function observeBeats(rail: HTMLElement, context: AudioContext, stream: MediaStream) {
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
  const wave = rail.querySelector<HTMLElement>(".minimap-wave");
  rail.toggleAttribute("data-system-audio", true);
  const timer = setInterval(() => {
    if (
      !wave?.isConnected ||
      wave.hidden ||
      !wave.hasAttribute("data-in-view") ||
      rail.matches(":hover, :has(> button:focus)")
    )
      return;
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
    bands.forEach(({ level }, i) => {
      const pulse = Math.max(
        level,
        (bands[0]?.level ?? 0) * 0.34,
        (bands[i - 1]?.level ?? 0) * 0.5,
        (bands[i + 1]?.level ?? 0) * 0.5,
      );
      rail.style.setProperty(`--beat-${i}`, (0.333 + 0.54 * pulse).toFixed(2));
    });
  }, 40);
  return () => {
    clearInterval(timer);
    rail.removeAttribute("data-system-audio");
    bands.forEach((_, i) => rail.style.removeProperty(`--beat-${i}`));
  };
}

async function syncSystemAudio(rail: HTMLElement, signal: AbortSignal, stop: () => void) {
  // Electron requires a desktop video track alongside loopback audio. Never request a
  // microphone or a camera. Drop video before inspecting or processing the stream.
  const desktop = { chromeMediaSource: "desktop" };
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: desktop },
    video: { mandatory: { ...desktop, maxFrameRate: 1 } },
  } as MediaStreamConstraints);
  for (const video of stream.getVideoTracks()) video.stop();
  const [track] = stream.getAudioTracks();
  if (signal.aborted || track?.label !== "System Audio" || track.readyState !== "live") {
    for (const audio of stream.getAudioTracks()) audio.stop();
    throw new Error("System audio unavailable");
  }
  signal.addEventListener("abort", () => track.stop(), { once: true });
  track.addEventListener("ended", stop, { signal });
  const context = new AudioContext();
  signal.addEventListener("abort", () => void context.close(), { once: true });
  await context.resume();
  signal.throwIfAborted();
  signal.addEventListener("abort", observeBeats(rail, context, stream), { once: true });
}

export function MinimapAudioSync() {
  const gt = useGT();
  const [session, setSession] = useState<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stop desktop capture when the rail unmounts
  useEffect(() => () => session?.abort(), [session]);
  const label = session ? gt`Stop system audio sync` : gt`Sync minimap to system audio…`;
  const toggle = async (button: HTMLButtonElement) => {
    if (session) {
      session.abort();
      return;
    }
    const rail = button.parentElement?.parentElement;
    const view = button.ownerDocument.defaultView;
    if (!rail || !view) return;
    const motion = view.matchMedia("(prefers-reduced-motion: reduce)");
    const confirmed = await readLocalApi()?.dialogs.confirm(
      gt`Animate the minimap using all system audio, including calls and alerts? Screen access is required to start. The video track stops immediately. Audio stays on this device and is never saved.`,
    );
    if (!confirmed || !button.isConnected || motion.matches) return;
    button.blur();
    const controller = new AbortController();
    const { signal } = controller;
    const stop = () => controller.abort();
    const fail = () => {
      if (signal.aborted) return;
      stop();
      toastManager.add({
        type: "error",
        title: gt`Could not start system audio sync. Check screen and system audio permissions.`,
      });
    };
    setSession(controller);
    const timeout = setTimeout(fail, 30000);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timeout);
        setSession(null);
      },
      { once: true },
    );
    motion.addEventListener("change", stop, { signal });
    view.addEventListener("pagehide", stop, { signal });
    await syncSystemAudio(rail, signal, stop).then(() => clearTimeout(timeout), fail);
  };
  return (
    <span
      data-active={session ? "" : undefined}
      className="absolute top-[calc(100%+1.5rem+6px)] left-1 z-10 inline-flex -translate-x-1/2 opacity-0 transition-opacity group-hover/minimap:opacity-100 focus-within:opacity-100 data-active:opacity-100 motion-reduce:hidden"
    >
      <Button
        type="button"
        aria-label={label}
        title={label}
        size="icon-micro"
        variant="ghost-muted"
        aria-pressed={!!session}
        onClick={(event) => void toggle(event.currentTarget)}
      >
        {session ? (
          <SquareIcon className="size-3 fill-current" />
        ) : (
          <AudioLinesIcon className="size-4" />
        )}
      </Button>
    </span>
  );
}
