import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

interface FakeProcessor {
  onaudioprocess: ((event: { readonly inputBuffer: AudioBuffer }) => void) | null;
}

/**
 * The browser's microphone in a Play: `navigator.mediaDevices` and `AudioContext`, which a test
 * host has neither of. A test makes the next open fail, or says samples into an open recording.
 */
export class FakeMicrophone extends Context.Service<
  FakeMicrophone,
  {
    /** Fails the next `getUserMedia`, as a browser does with no microphone (`NotFoundError`). */
    readonly failNextOpen: (name: string) => void;
    /** Delivers `samples` to every recording open now, as one processed audio buffer. */
    readonly say: (samples: Float32Array) => void;
    /** How many recordings are open. */
    readonly open: () => number;
  }
>()("@t3tools/web-effect/testkit/FakeMicrophone") {}

const install = () => {
  let nextFailure: string | null = null;
  const processors = new Set<FakeProcessor>();
  const mediaDevices = {
    enumerateDevices: async () => [{ kind: "audioinput", deviceId: "mic-1", label: "Mic" }],
    getUserMedia: async () => {
      const failure = nextFailure;
      nextFailure = null;
      if (failure !== null) throw Object.assign(new Error(failure), { name: failure });
      return { getTracks: () => [{ stop: () => {} }] };
    },
  };
  class FakeAudioContext {
    readonly sampleRate: number;
    readonly destination = {};
    private readonly owned = new Set<FakeProcessor>();
    constructor(options?: { readonly sampleRate?: number }) {
      this.sampleRate = options?.sampleRate ?? 48_000;
    }
    createScriptProcessor() {
      const processor: FakeProcessor & { connect: () => void; disconnect: () => void } = {
        onaudioprocess: null,
        connect: () => {},
        disconnect: () => {},
      };
      processors.add(processor);
      this.owned.add(processor);
      return processor;
    }
    createMediaStreamSource() {
      return { connect: () => {}, disconnect: () => {} };
    }
    async close() {
      for (const processor of this.owned) processors.delete(processor);
    }
  }
  const saved = {
    navigator: Object.getOwnPropertyDescriptor(globalThis.navigator, "mediaDevices"),
    audio: Object.getOwnPropertyDescriptor(globalThis, "AudioContext"),
  };
  Object.defineProperty(globalThis.navigator, "mediaDevices", {
    value: mediaDevices,
    configurable: true,
  });
  Object.defineProperty(globalThis, "AudioContext", {
    value: FakeAudioContext,
    configurable: true,
    writable: true,
  });
  const service = FakeMicrophone.of({
    failNextOpen: (name) => {
      nextFailure = name;
    },
    say: (samples) => {
      const inputBuffer = { getChannelData: () => samples } as unknown as AudioBuffer;
      for (const processor of processors) processor.onaudioprocess?.({ inputBuffer });
    },
    open: () => processors.size,
  });
  const restore = () => {
    if (saved.navigator === undefined) Reflect.deleteProperty(globalThis.navigator, "mediaDevices");
    else Object.defineProperty(globalThis.navigator, "mediaDevices", saved.navigator);
    if (saved.audio === undefined) Reflect.deleteProperty(globalThis, "AudioContext");
    else Object.defineProperty(globalThis, "AudioContext", saved.audio);
  };
  return { service, restore };
};

/** Installs the fake microphone while the layer is in scope. */
export const layer = Layer.effect(
  FakeMicrophone,
  Effect.acquireRelease(Effect.sync(install), ({ restore }) => Effect.sync(restore)).pipe(
    Effect.map(({ service }) => service),
  ),
);
