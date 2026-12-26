import { expect, it, vi } from "vite-plus/test";
import { requestMicrophone } from "./requestMicrophone";

function setup(input: {
  readonly getUserMedia: ReturnType<typeof vi.fn>;
  readonly platform?: string;
  readonly restartAudioService?: () => Promise<boolean>;
}) {
  const navigator = vi.spyOn(globalThis, "navigator", "get").mockReturnValue({
    mediaDevices: { getUserMedia: input.getUserMedia },
  } as unknown as Navigator);
  vi.stubGlobal("window", {
    desktopBridge: {
      getClientPlatform: () => input.platform ?? "linux",
      ...(input.restartAudioService ? { restartAudioService: input.restartAudioService } : {}),
    },
  });
  return {
    [Symbol.dispose]() {
      navigator.mockRestore();
      vi.unstubAllGlobals();
    },
  };
}

it.each(["NotFoundError"])("reopens the Linux desktop microphone once after %s", async (name) => {
  const stream = {} as MediaStream;
  const getUserMedia = vi
    .fn()
    .mockRejectedValueOnce(new DOMException("Disconnected", name))
    .mockResolvedValue(stream);
  const restartAudioService = vi.fn().mockResolvedValue(true);
  using _env = setup({ getUserMedia, restartAudioService });
  expect(await requestMicrophone("")).toBe(stream);
  expect(getUserMedia.mock.calls).toEqual([[{ audio: true }], [{ audio: true }]]);
  expect(restartAudioService).toHaveBeenCalledOnce();
});

it("replaces a stalled macOS audio service and releases the late stream", async () => {
  vi.useFakeTimers();
  const stop = vi.fn();
  const late = Promise.withResolvers<MediaStream>();
  const stream = {} as MediaStream;
  const getUserMedia = vi.fn().mockReturnValueOnce(late.promise).mockResolvedValue(stream);
  const restartAudioService = vi.fn().mockResolvedValue(true);
  using _env = setup({ getUserMedia, platform: "darwin", restartAudioService });
  try {
    const opened = requestMicrophone("");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await opened).toBe(stream);
    expect(restartAudioService).toHaveBeenCalledOnce();
    late.resolve({ getTracks: () => [{ stop }] } as unknown as MediaStream);
    await vi.advanceTimersByTimeAsync(0);
    expect(stop).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("lets a staggered stalled open reuse the replacement instead of killing it", async () => {
  vi.useFakeTimers();
  // Start after the earlier test's recovery so this request does not reuse it.
  vi.setSystemTime(Date.now() + 60_000);
  const stream = {} as MediaStream;
  const getUserMedia = vi
    .fn()
    .mockReturnValueOnce(new Promise(() => {}))
    .mockReturnValueOnce(new Promise(() => {}))
    .mockResolvedValue(stream);
  const restartAudioService = vi.fn().mockResolvedValue(true);
  using _env = setup({ getUserMedia, platform: "darwin", restartAudioService });
  try {
    const first = requestMicrophone("");
    await vi.advanceTimersByTimeAsync(600);
    const second = requestMicrophone("");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await first).toBe(stream);
    expect(await second).toBe(stream);
    expect(restartAudioService).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("lets an open that starts during a replacement reuse it", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.now() + 120_000);
  const stream = {} as MediaStream;
  const getUserMedia = vi
    .fn()
    .mockReturnValueOnce(new Promise(() => {}))
    .mockReturnValueOnce(new Promise(() => {}))
    .mockResolvedValue(stream);
  const restarted = Promise.withResolvers<boolean>();
  const restartAudioService = vi.fn(() => restarted.promise);
  using _env = setup({ getUserMedia, platform: "darwin", restartAudioService });
  try {
    const first = requestMicrophone("");
    await vi.advanceTimersByTimeAsync(5_000);
    const second = requestMicrophone("");
    await vi.advanceTimersByTimeAsync(1_000);
    restarted.resolve(true);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await first).toBe(stream);
    expect(await second).toBe(stream);
    expect(restartAudioService).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("retries recovery after a restart was skipped", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.now() + 180_000);
  const stream = {} as MediaStream;
  const getUserMedia = vi
    .fn()
    .mockReturnValueOnce(new Promise(() => {}))
    .mockReturnValueOnce(new Promise(() => {}))
    .mockResolvedValue(stream);
  const restartAudioService = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  using _env = setup({ getUserMedia, platform: "darwin", restartAudioService });
  try {
    void requestMicrophone("");
    await vi.advanceTimersByTimeAsync(3_000);
    const second = requestMicrophone("");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await second).toBe(stream);
    expect(restartAudioService).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
