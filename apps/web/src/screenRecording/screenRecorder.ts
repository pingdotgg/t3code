import { chooseRecordingMicrophone } from "~/speech/browserMicrophones";
import workletUrl from "~/speech/pcmWorklet.ts?worker&url";
import { requestMicrophone } from "~/speech/requestMicrophone";

/** Matches the dictation limit, so the spoken transcript and the clip end together. */
const SCREEN_RECORDING_MAX_DURATION_MS = 5 * 60_000 - 5_000;

export type ScreenRecordingAutoStop = "size" | "duration" | "source-ended" | "failed";

export interface ScreenRecordingResult {
  readonly video: File;
  /** 16 kHz mono Float32 samples of the system track, when the caller asked for them. */
  readonly systemPcm: Float32Array | null;
}

export interface ActiveScreenRecording {
  readonly startedAt: number;
  readonly stop: () => Promise<ScreenRecordingResult>;
  readonly cancel: () => void;
}

// Chromium's desktop capture constraints, which the DOM types do not describe.
interface DesktopCaptureConstraints {
  readonly audio: false | { readonly mandatory: { readonly chromeMediaSource: "desktop" } };
  readonly video: {
    readonly mandatory: {
      readonly chromeMediaSource: "desktop";
      readonly chromeMediaSourceId: string;
      readonly maxFrameRate: number;
      readonly maxWidth: number;
      readonly maxHeight: number;
    };
  };
}

const WITH_AUDIO = [
  "video/mp4;codecs=avc1,mp4a.40.2",
  "video/mp4;codecs=avc1,opus",
  "video/webm;codecs=vp9,opus",
  "video/webm",
] as const;
const VIDEO_ONLY = ["video/mp4;codecs=avc1", "video/webm;codecs=vp9", "video/webm"] as const;

const stopTracks = (stream: MediaStream | null) =>
  stream?.getTracks().forEach((track) => track.stop());

function clipName(startedAt: number, mimeType: string) {
  const time = new Date(startedAt);
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}-${pad(time.getHours())}${pad(time.getMinutes())}${pad(time.getSeconds())}`;
  return `screen-recording-${stamp}.${mimeType.startsWith("video/mp4") ? "mp4" : "webm"}`;
}

function concatPcm(chunks: ReadonlyArray<Float32Array>): Float32Array {
  const pcm = new Float32Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    pcm.set(chunk, offset);
    offset += chunk.length;
  }
  return pcm;
}

/**
 * Records a desktop capture source into one clip. The microphone and system audio are mixed for
 * playback; the system track can also be tapped as 16 kHz PCM, so its speech is transcribed apart
 * from the user's dictation.
 */
export async function startScreenRecording(options: {
  readonly sourceId: string;
  readonly microphone: boolean;
  /** Windows only: Chromium captures system output as loopback there. */
  readonly systemAudio: boolean;
  readonly captureSystemPcm: boolean;
  readonly maxBytes: number;
  readonly onAutoStop: (reason: ScreenRecordingAutoStop) => void;
}): Promise<ActiveScreenRecording> {
  let desktop: MediaStream | null = null;
  let microphone: MediaStream | null = null;
  let context: AudioContext | null = null;
  let worklet: AudioWorkletNode | null = null;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    worklet?.port.close();
    worklet?.disconnect();
    stopTracks(desktop);
    stopTracks(microphone);
    void context?.close();
  };
  try {
    const constraints: DesktopCaptureConstraints = {
      audio: options.systemAudio ? { mandatory: { chromeMediaSource: "desktop" } } : false,
      video: {
        mandatory: {
          chromeMediaSource: "desktop",
          chromeMediaSourceId: options.sourceId,
          maxFrameRate: 30,
          maxWidth: 2560,
          maxHeight: 1600,
        },
      },
    };
    desktop = await navigator.mediaDevices.getUserMedia(
      constraints as unknown as MediaStreamConstraints,
    );
    if (options.microphone) {
      microphone = await requestMicrophone(await chooseRecordingMicrophone());
    }
    const systemTracks = desktop.getAudioTracks();
    const audioInputs = [...systemTracks, ...(microphone?.getAudioTracks() ?? [])];
    const tracks: MediaStreamTrack[] = [...desktop.getVideoTracks()];
    const systemChunks: Float32Array[] = [];
    const systemFlushed = Promise.withResolvers<void>();
    if (audioInputs.length > 0) {
      context = new AudioContext();
      const mix = context.createMediaStreamDestination();
      if (systemTracks.length > 0) {
        const system = context.createMediaStreamSource(new MediaStream(systemTracks));
        system.connect(mix);
        if (options.captureSystemPcm) {
          await context.audioWorklet.addModule(workletUrl);
          worklet = new AudioWorkletNode(context, "t3-pcm-capture", { channelCount: 1 });
          worklet.port.onmessage = ({ data }: MessageEvent<Float32Array | number | string>) => {
            if (data instanceof Float32Array) systemChunks.push(data);
            else if (data === "stopped") systemFlushed.resolve();
          };
          system.connect(worklet);
          // The processor outputs silence; the connection only keeps it running.
          worklet.connect(context.destination);
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
          worklet.port.postMessage("start");
        }
      }
      if (microphone) context.createMediaStreamSource(microphone).connect(mix);
      await context.resume();
      tracks.push(...mix.stream.getAudioTracks());
    }

    const stream = new MediaStream(tracks);
    const candidates = audioInputs.length > 0 ? WITH_AUDIO : VIDEO_ONLY;
    const mimeType = candidates.find((candidate) => MediaRecorder.isTypeSupported(candidate));
    const settings = desktop.getVideoTracks()[0]?.getSettings();
    // Screen content compresses well; this keeps a five-minute 1080p clip under 50 MB.
    const videoBitsPerSecond = Math.round(
      Math.min(
        4_000_000,
        Math.max(
          800_000,
          (settings?.width ?? 1920) *
            (settings?.height ?? 1080) *
            (settings?.frameRate ?? 30) *
            0.02,
        ),
      ),
    );
    const recorder = new MediaRecorder(stream, {
      ...(mimeType ? { mimeType } : {}),
      videoBitsPerSecond,
      audioBitsPerSecond: 96_000,
    });
    const chunks: Blob[] = [];
    let bytes = 0;
    let autoStopped = false;
    let stopping = false;
    const autoStop = (reason: ScreenRecordingAutoStop) => {
      if (autoStopped || stopping) return;
      autoStopped = true;
      options.onAutoStop(reason);
    };
    // An encoder or capture failure ends the recorder on its own; the caller must still stop and release.
    recorder.addEventListener("error", () => autoStop("failed"));
    recorder.addEventListener("stop", () => autoStop("failed"));
    recorder.ondataavailable = (event) => {
      if (event.data.size === 0) return;
      chunks.push(event.data);
      bytes += event.data.size;
      // Chunks arrive each second; stopping a few seconds early leaves room for the last one.
      if (bytes + videoBitsPerSecond / 2 >= options.maxBytes) autoStop("size");
    };
    for (const track of desktop.getVideoTracks()) {
      track.addEventListener("ended", () => autoStop("source-ended"), { once: true });
    }
    // A source that closed during setup missed its `ended` event; without this the clip is audio only.
    if (desktop.getVideoTracks().some((track) => track.readyState === "ended")) {
      throw new Error("The selected source closed before recording started.");
    }
    const startedAt = Date.now();
    const durationTimer = window.setTimeout(
      () => autoStop("duration"),
      SCREEN_RECORDING_MAX_DURATION_MS,
    );
    recorder.start(1_000);

    const finish = async (): Promise<ScreenRecordingResult> => {
      stopping = true;
      window.clearTimeout(durationTimer);
      const recorderStopped = new Promise<void>((resolve) => {
        if (recorder.state === "inactive") resolve();
        else recorder.addEventListener("stop", () => resolve(), { once: true });
      });
      if (recorder.state !== "inactive") recorder.stop();
      if (worklet) {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
        worklet.port.postMessage("stop");
        // The processor sends its last partial chunk before it reports that it stopped.
        await Promise.race([
          systemFlushed.promise,
          new Promise((resolve) => window.setTimeout(resolve, 1_000)),
        ]);
      }
      await recorderStopped;
      const type = recorder.mimeType || mimeType || "video/webm";
      const systemPcm = options.captureSystemPcm ? concatPcm(systemChunks) : null;
      release();
      if (chunks.length === 0) throw new Error("The recording is empty.");
      return {
        video: new File(chunks, clipName(startedAt, type), { type: type.split(";")[0] ?? type }),
        systemPcm,
      };
    };
    let finished: Promise<ScreenRecordingResult> | null = null;
    return {
      startedAt,
      stop: () => {
        finished ??= finish().finally(release);
        return finished;
      },
      cancel: () => {
        stopping = true;
        window.clearTimeout(durationTimer);
        recorder.ondataavailable = null;
        if (recorder.state !== "inactive") recorder.stop();
        chunks.length = 0;
        release();
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}
