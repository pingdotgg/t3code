import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { VoiceTranscriber } from "@t3tools/client-runtime/voice-input";
import type { ParakeetState } from "../../native/parakeet";

const platform = vi.hoisted(() => ({
  OS: "ios" as "ios" | "android",
  Version: "18.5" as string | number,
}));
vi.mock("react-native", () => ({ Platform: platform }));

import {
  deviceVoiceMethod,
  PARAKEET_V3_MODEL_ID,
  type DeviceVoiceMethod,
} from "./deviceVoiceMethod";
import {
  resolveVoiceTranscriber,
  type VoiceRoute,
  type VoiceTranscriberSources,
} from "./voiceTranscriberResolution";

const transcriber = (name: string): VoiceTranscriber =>
  ({
    name,
    prepare: async () => ({ locale: "en", transcribe: async () => name }),
  }) as VoiceTranscriber;
const mac = transcriber("mac");
const apple = transcriber("apple");
const parakeet = transcriber("parakeet");

function sources(overrides: {
  route?: VoiceRoute | null | Promise<VoiceRoute | null>;
  method?: DeviceVoiceMethod;
  parakeet?: ParakeetState | null;
  system?: VoiceTranscriber | null | Promise<VoiceTranscriber | null>;
}) {
  const calls: string[] = [];
  const value: VoiceTranscriberSources = {
    route: async () => {
      calls.push("route");
      return (await overrides.route) ?? null;
    },
    deviceMethod: async () => {
      calls.push("method");
      return overrides.method ?? "apple-speech";
    },
    parakeet: () => overrides.parakeet ?? null,
    parakeetTranscriber: () => parakeet,
    systemTranscriber: async () => {
      calls.push("system");
      return (await overrides.system) ?? null;
    },
  };
  return { value, calls };
}

const ready: ParakeetState = { status: "ready", computeUnits: "neural-engine" };
const resolve = (input: ReturnType<typeof sources>) =>
  resolveVoiceTranscriber(input.value, new AbortController().signal).catch(
    (error: unknown) => error,
  );

beforeEach(() => {
  platform.OS = "ios";
  platform.Version = "18.5";
});

describe("deviceVoiceMethod", () => {
  it.each([
    [undefined, "apple-speech"],
    [null, "apple-speech"],
    ["handy-computer/parakeet-ultra-gguf", "apple-speech"],
    [PARAKEET_V3_MODEL_ID, "parakeet"],
  ] as const)("reads %s as %s", (stored, method) => {
    expect(deviceVoiceMethod(stored)).toBe(method);
  });
});

describe("resolveVoiceTranscriber", () => {
  it("uses the chosen environment when it can transcribe", async () => {
    expect(await resolve(sources({ route: { transcriber: mac }, system: apple }))).toBe(mac);
  });

  // B1, D1: the reason is reported and on-device engines are never consulted.
  it.each([
    [
      { kind: "disconnected", label: "Studio Mac" },
      "Studio Mac isn't connected. See Settings → Voice.",
    ],
    [
      { kind: "unable", label: "Studio Mac" },
      "Studio Mac can't transcribe right now. See Settings → Voice.",
    ],
    [{ kind: "unpaired" }, "Your voice environment is no longer paired. See Settings → Voice."],
  ] as const)(
    "explains an unusable environment (%o) without falling back",
    async (problem, message) => {
      const input = sources({
        route: { problem },
        system: apple,
        parakeet: ready,
        method: "parakeet",
      });
      expect(await resolve(input)).toMatchObject({ code: "unavailable", message });
      expect(input.calls).toEqual(["route"]);
    },
  );

  // B2: a tap at launch waits for the saved choice instead of starting on this device.
  it("waits for the saved choice before looking at this device", async () => {
    const route = Promise.withResolvers<VoiceRoute | null>();
    const input = sources({ route: route.promise, system: apple });
    const result = resolve(input);
    expect(input.calls).toEqual(["route"]);

    route.resolve({ problem: { kind: "disconnected", label: "Studio Mac" } });
    expect(await result).toMatchObject({ code: "unavailable" });
    expect(input.calls).toEqual(["route"]);
  });

  it("waits for the on-device check before reporting that nothing can transcribe", async () => {
    const system = Promise.withResolvers<VoiceTranscriber | null>();
    const input = sources({ system: system.promise });
    const result = resolve(input);
    system.resolve(apple);
    expect(await result).toBe(apple);
    expect(input.calls).toEqual(["route", "method", "system"]);
  });

  it("uses Parakeet when it is chosen and ready, without probing Apple Speech", async () => {
    const input = sources({ method: "parakeet", parakeet: ready, system: apple });
    expect(await resolve(input)).toBe(parakeet);
    expect(input.calls).toEqual(["route", "method"]);
  });

  // A19: a missing model asks for the download and never quietly uses Apple Speech.
  it.each([
    ["not-downloaded", "Download Parakeet in Settings → Voice."],
    ["incomplete", "Download Parakeet in Settings → Voice."],
    ["downloading", "Download Parakeet in Settings → Voice."],
    ["unsupported", "Parakeet needs a newer device. See Settings → Voice."],
  ] as const)("explains a chosen Parakeet that is %s", async (status, message) => {
    const input = sources({
      method: "parakeet",
      parakeet: { status, computeUnits: "neural-engine" },
      system: apple,
    });
    expect(await resolve(input)).toMatchObject({ code: "unavailable", message });
    expect(input.calls).not.toContain("system");
  });

  it("uses Apple Speech when it is the method even if Parakeet is downloaded", async () => {
    expect(await resolve(sources({ method: "apple-speech", parakeet: ready, system: apple }))).toBe(
      apple,
    );
  });

  it("ignores a Parakeet choice where the platform has no Parakeet", async () => {
    platform.OS = "android";
    expect(await resolve(sources({ method: "parakeet", parakeet: null, system: apple }))).toBe(
      apple,
    );
  });

  // B3: nothing on this device can transcribe.
  it.each([
    [
      "ios",
      "18.5",
      { status: "not-downloaded" },
      "Apple Speech needs iOS 26. Download Parakeet in Settings → Voice.",
    ],
    [
      "ios",
      "18.5",
      { status: "ready" },
      "Apple Speech needs iOS 26. Choose Parakeet in Settings → Voice.",
    ],
    [
      "ios",
      "26.1",
      { status: "not-downloaded" },
      "Apple Speech isn't available here. Download Parakeet in Settings → Voice.",
    ],
    [
      "ios",
      "27.2",
      { status: "ready" },
      "Apple Speech isn't available here. Choose Parakeet in Settings → Voice.",
    ],
    [
      "ios",
      "18.5",
      { status: "unsupported" },
      "This device can't transcribe speech. See Settings → Voice.",
    ],
    ["android", 36, null, "This device can't transcribe speech. See Settings → Voice."],
  ] as const)(
    "explains that %s %s with Parakeet %o cannot transcribe",
    async (os, version, state, message) => {
      platform.OS = os;
      platform.Version = version;
      const parakeetState = state && { ...state, computeUnits: "neural-engine" as const };
      expect(await resolve(sources({ parakeet: parakeetState, system: null }))).toMatchObject({
        code: "unavailable",
        message,
      });
    },
  );

  it("stops waiting when the tap is cancelled", async () => {
    const controller = new AbortController();
    const input = sources({ route: null });
    input.value = {
      ...input.value,
      deviceMethod: () => {
        controller.abort();
        return Promise.resolve("apple-speech");
      },
    };
    const error = await resolveVoiceTranscriber(input.value, controller.signal).catch(
      (failure: unknown) => failure,
    );
    expect(error).toMatchObject({ code: "cancelled" });
    expect(input.calls).not.toContain("system");
  });
});
