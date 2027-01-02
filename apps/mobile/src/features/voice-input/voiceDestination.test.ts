import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  chooseVoiceDestination,
  disconnectedVoiceDestinationAtom,
  voiceGrantAtom,
  voiceRouteAtom,
} from "./voiceDestination";
import { readVoiceGrant } from "./voiceGrantStorage";

const mocks = vi.hoisted(() => ({
  read: vi.fn<() => Promise<string | null>>(async () => null),
  write: vi.fn(),
  markerRead: vi.fn<(path: string) => string>(),
  markerWrite: vi.fn<(path: string, id: string) => void>(),
  markerDelete: vi.fn<(path: string) => void>(),
  probe: vi.fn(),
  fetch: vi.fn<typeof fetch>(),
}));
// null takes a host offline; each number is one established connection to it.
const link = await vi.hoisted(async () => {
  const { Atom } = await import("effect/reactivity");
  return Atom.family((_id: string) => Atom.make<number | null>(0));
});
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({ decodeRecording: async () => new Uint8Array([0, 0]) }),
}));
vi.mock("expo/fetch", () => ({ fetch: mocks.fetch }));
vi.mock("expo-file-system", () => ({
  Paths: { document: "file:///app/" },
  File: class {
    readonly path: string;
    constructor(...parts: string[]) {
      this.path = parts.join("/");
    }
    textSync = () => mocks.markerRead(this.path);
    writeSync = (id: string) => mocks.markerWrite(this.path, id);
    exists = true;
    delete = () => mocks.markerDelete(this.path);
    write(id: string) {
      return Promise.resolve().then(() => this.writeSync(id));
    }
  },
}));
vi.mock("expo-secure-store", () => ({
  getItemAsync: mocks.read,
  setItem: mocks.write,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
}));
vi.mock("../../lib/uuid", () => {
  let nextGrant = 0;
  return { uuidv4: () => `test-grant-${++nextGrant}` };
});
vi.mock("../../state/launch-fresh", () => ({ launchFreshAtom: Atom.make(true) }));
vi.mock("../../lib/protectedData", () => ({ whenProtectedDataAvailable: async () => {} }));
vi.mock("../../connection/runtime", async () => ({
  connectionAtomRuntime: Atom.runtime((await import("effect/http")).FetchHttpClient.layer),
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: Atom.make(AsyncResult.success({})),
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: {
    presentationAtom: Atom.family((id: string) => {
      mocks.probe(id);
      return Atom.make((get) => ({
        entry: { target: { label: id } },
        connection: { phase: id === "offline" || get(link(id)) === null ? "offline" : "connected" },
        serverConfig: {
          environment: {
            capabilities: { voiceTranscription: true, cloudVoiceTranscription: true },
          },
        },
      }));
    }),
  },
}));
vi.mock("../../state/session", async () => {
  const Option = await import("effect/Option");
  return {
    environmentSession: {
      preparedConnectionValueAtom: Atom.family((environmentId: string) =>
        Atom.make((get) => {
          const connection = get(link(environmentId));
          return connection === null
            ? Option.none()
            : Option.some({
                environmentId,
                httpBaseUrl: `https://${environmentId}.test`,
                // Only connection 1 decodes M4A.
                descriptor: { capabilities: connection === 1 ? { voiceM4a: "decode" } : {} },
                httpAuthorization: { _tag: "Bearer", token: `fixture-${connection}` },
              });
        }),
      ),
      sessionStateAtom: Atom.family((_id: string) => Atom.make(true)),
    },
    sessionHasScope: () => true,
  };
});

const readyStatus = () =>
  Response.json({
    supported: true,
    state: "ready",
    modelId: "fixture",
    model: "Fixture",
    size: 1,
    supportsStreaming: false,
    supportsTranslation: false,
    acceleration: "cpu",
    modelUnloadTimeout: "never",
    gpuDevices: [],
    benchmarkTier: "cpu",
  });

it.each(["secure store", "marker", "both stores"])(
  "revokes across restarts when writing to %s fails",
  async (failedStore) => {
    let saved: string | null = null;
    const markers = new Map<string, string>();
    mocks.read.mockImplementation(async () => saved);
    mocks.write.mockImplementation((_key: string, value: string) => {
      saved = value;
    });
    mocks.markerRead.mockImplementation((path) => markers.get(path) ?? "");
    mocks.markerWrite.mockImplementation((path, id) => {
      markers.set(path, id);
    });
    mocks.markerDelete.mockImplementation((path) => {
      markers.delete(path);
    });
    const host = EnvironmentId.make("my-server");
    try {
      chooseVoiceDestination(host);
      expect([...markers.values()]).toEqual([appAtomRegistry.get(voiceGrantAtom)?.id]);
      expect((await readVoiceGrant())?.destination.environmentId).toBe(host);
      mocks.markerRead.mockReturnValueOnce("");
      expect(await readVoiceGrant()).toBeNull();
      const previous = saved;
      const failedWrite = failedStore === "secure store" ? mocks.write : mocks.markerWrite;
      failedWrite.mockImplementationOnce(() => {
        throw new Error("storage unavailable");
      });
      // Android can report success without replacing the saved grant.
      if (failedStore === "both stores") mocks.write.mockImplementationOnce(() => {});
      chooseVoiceDestination(null);
      expect(saved).toBe(failedStore === "marker" ? "null" : previous);
      expect(await readVoiceGrant()).toBeNull();
      chooseVoiceDestination(host);
      failedWrite.mockImplementationOnce(() => {
        throw new Error("storage unavailable");
      });
      expect(() => chooseVoiceDestination(EnvironmentId.make("other-host"))).toThrow();
      expect(appAtomRegistry.get(voiceGrantAtom)).toBeNull();
      expect(await readVoiceGrant()).toBeNull();
    } finally {
      mocks.read.mockReset();
      mocks.write.mockReset();
      mocks.markerRead.mockReset();
      mocks.markerWrite.mockReset();
      mocks.markerDelete.mockReset();
      appAtomRegistry.reset();
    }
  },
);

it("keeps local as the default and never reuses consent for an offline or reselected host", async () => {
  const unmount = appAtomRegistry.mount(voiceRouteAtom);
  try {
    expect(appAtomRegistry.get(voiceRouteAtom)).toBeNull();
    expect(mocks.probe).not.toHaveBeenCalled();
    chooseVoiceDestination(EnvironmentId.make("offline"));
    expect(appAtomRegistry.get(voiceRouteAtom)).toEqual({ transcriber: null });
    // Its keys cannot be read while it is offline, which must not hide the mic.
    chooseVoiceDestination(EnvironmentId.make("offline"), "openai");
    expect(appAtomRegistry.get(disconnectedVoiceDestinationAtom)).toBe("offline");
    const host = EnvironmentId.make("my-server");
    chooseVoiceDestination(host);
    const first = appAtomRegistry.get(voiceRouteAtom)?.transcriber;
    expect(first).toBeTruthy();
    chooseVoiceDestination(null);
    expect(appAtomRegistry.get(voiceRouteAtom)).toBeNull();
    chooseVoiceDestination(host);
    const current = appAtomRegistry.get(voiceRouteAtom)?.transcriber;
    await expect(first!.prepare({ signal: new AbortController().signal })).rejects.toThrow(
      "Your transcription choice changed.",
    );
    expect(mocks.fetch).not.toHaveBeenCalled();
    mocks.fetch
      .mockResolvedValueOnce(readyStatus())
      .mockResolvedValueOnce(Response.json({ text: "hello" }));
    const options = { signal: new AbortController().signal };
    const recording = await current!.prepare(options);
    await expect(recording.transcribe("file:///voice.m4a", options)).resolves.toBe("hello");
    expect(mocks.fetch.mock.calls.map(([url, init]) => [String(url), init?.redirect])).toEqual([
      ["https://my-server.test/api/voice/status", "error"],
      ["https://my-server.test/api/voice/transcribe", "error"],
    ]);
    chooseVoiceDestination(host, "openai");
    const cloud = appAtomRegistry.get(voiceRouteAtom)!.transcriber!;
    mocks.fetch.mockResolvedValueOnce(Response.json({ openai: false, xai: true }));
    const missingKey = await cloud.prepare(options);
    await expect(missingKey.start?.("file:///voice.m4a", options)).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("Add your OpenAI API key"),
    });
    mocks.fetch.mockResolvedValueOnce(Response.json({ openai: true, xai: true }));
    const recorded = await cloud.prepare(options);
    chooseVoiceDestination(host, "xai");
    await expect(recorded.transcribe("file:///voice.m4a", options)).rejects.toThrow(
      "Your transcription choice changed.",
    );
    mocks.fetch
      .mockResolvedValueOnce(Response.json({ openai: true, xai: true }))
      .mockResolvedValueOnce(Response.json({ text: "cloud" }));
    const next = await appAtomRegistry.get(voiceRouteAtom)!.transcriber!.prepare(options);
    await expect(next.transcribe("file:///voice.m4a", options)).resolves.toBe("cloud");
    mocks.fetch.mockResolvedValueOnce(
      Response.json(
        {
          _tag: "CloudSpeechError",
          provider: "xai",
          reason: "rejected-key",
        },
        { status: 422 },
      ),
    );
    await expect(next.transcribe("file:///voice.m4a", options)).rejects.toMatchObject({
      _tag: "VoiceTranscriptionError",
      code: "transcription-failed",
      message: expect.stringContaining("rejected this API key"),
    });
    expect(mocks.fetch.mock.calls.slice(2).map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/api/voice/cloud/keys",
      "/api/voice/cloud/keys",
      "/api/voice/cloud/keys",
      "/api/voice/cloud/xai/transcribe",
      "/api/voice/cloud/xai/transcribe",
    ]);
    // OpenRouter without a model is no destination; with one, the exact id travels with the audio.
    chooseVoiceDestination(host, "openrouter");
    expect(appAtomRegistry.get(voiceRouteAtom)).toBeNull();
    chooseVoiceDestination(host, "openrouter", "acme/transcribe-1");
    mocks.fetch
      .mockResolvedValueOnce(Response.json({ openai: true, xai: true, openrouter: true }))
      .mockResolvedValueOnce(Response.json({ text: "routed" }));
    const routed = await appAtomRegistry.get(voiceRouteAtom)!.transcriber!.prepare(options);
    await expect(routed.transcribe("file:///voice.m4a", options)).resolves.toBe("routed");
    const upload = new URL(String(mocks.fetch.mock.lastCall![0]));
    expect(upload.pathname).toBe("/api/voice/cloud/openrouter/transcribe");
    expect(upload.searchParams.get("model")).toBe("acme/transcribe-1");
    const failWrite = () => {
      throw new Error("Device storage is unavailable");
    };
    mocks.markerWrite.mockImplementationOnce(failWrite);
    mocks.write.mockImplementationOnce(failWrite);
    expect(() => chooseVoiceDestination(null)).toThrow("Device storage is unavailable");
    // Android reports a secure write that never reached disk as saved.
    mocks.markerWrite.mockImplementationOnce(failWrite);
    mocks.markerDelete.mockImplementationOnce(failWrite);
    expect(() => chooseVoiceDestination(null)).toThrow("Device storage is unavailable");
    expect(appAtomRegistry.get(voiceGrantAtom)).toBeNull();
    await expect(current!.prepare(options)).rejects.toThrow("Your transcription choice changed.");
  } finally {
    unmount();
    appAtomRegistry.reset();
  }
});

it.each(["before", "after"])(
  "sends a recording whose connection dropped %s the host was checked on the next one",
  async (when) => {
    const unmount = appAtomRegistry.mount(voiceRouteAtom);
    const host = EnvironmentId.make(`flaky-host-${when}`);
    const options = { signal: new AbortController().signal };
    mocks.fetch.mockReset();
    try {
      appAtomRegistry.set(link(host), 1);
      chooseVoiceDestination(host);
      if (when === "before") mocks.fetch.mockRejectedValueOnce(new Error("network lost"));
      else mocks.fetch.mockResolvedValueOnce(readyStatus());
      const recording = await appAtomRegistry.get(voiceRouteAtom)!.transcriber!.prepare(options);
      await expect(recording.start!("file:///voice.m4a", options)).resolves.toBeNull();
      appAtomRegistry.set(link(host), null);
      await expect(recording.transcribe("file:///voice.m4a", options)).rejects.toMatchObject({
        code: "transcription-failed",
        message: expect.stringContaining("Your recording is saved"),
      });
      appAtomRegistry.set(link(host), 2);
      mocks.fetch.mockResolvedValueOnce(Response.json({ text: "kept" }));
      await expect(recording.transcribe("file:///voice.m4a", options)).resolves.toBe("kept");
      expect(new Headers(mocks.fetch.mock.lastCall![1]?.headers).get("authorization")).toBe(
        "Bearer fixture-2",
      );
    } finally {
      unmount();
      appAtomRegistry.reset();
    }
  },
);
