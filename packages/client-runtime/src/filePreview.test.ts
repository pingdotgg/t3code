import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { FILE_TEXT_PREVIEW_MAX_BYTES } from "@t3tools/shared/filePreview";
import {
  ANDROID_WEBVIEW_LOAD_TIMEOUT_MS,
  ASSET_URL_REFRESH_TIMEOUT_MS,
  createAndroidWebViewLoadWatchdog,
  readFilePreviewResponse,
  refreshAssetUrlWithTimeout,
} from "./filePreview.ts";

describe("readFilePreviewResponse", () => {
  it("supports native AbortSignal implementations without throwIfAborted", async () => {
    const signal = new AbortController().signal;
    Object.defineProperty(signal, "throwIfAborted", { value: undefined });
    await expect(readFilePreviewResponse(new Response("native text"), signal)).resolves.toEqual({
      text: "native text",
      truncated: false,
    });
  });

  it("stops consuming an unbounded response and cancels its stream", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(FILE_TEXT_PREVIEW_MAX_BYTES).fill(97));
      },
      cancel() {
        cancelled = true;
      },
    });
    const result = await readFilePreviewResponse(new Response(body), new AbortController().signal);
    expect(result.text.length).toBe(FILE_TEXT_PREVIEW_MAX_BYTES);
    expect(result.truncated).toBe(true);
    expect(cancelled).toBe(true);
  });

  it("rejects a file that ends before its known size", async () => {
    const signal = new AbortController().signal;
    await expect(readFilePreviewResponse(new Response("half"), signal, 8)).rejects.toThrow(
      "could not be loaded",
    );
  });
});

describe("createAndroidWebViewLoadWatchdog", () => {
  it("fires on Android after silence and ignores repeated non-advancing progress", () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const onTimeout = vi.fn();
    const watchdog = createAndroidWebViewLoadWatchdog(
      "android",
      "http://host/page.html",
      onTimeout,
    );
    expect(watchdog).not.toBeNull();

    watchdog?.noteProgress(0.1);
    vi.advanceTimersByTime(ANDROID_WEBVIEW_LOAD_TIMEOUT_MS - 1);
    // Repeated initial progress from a silent load must not extend the deadline.
    watchdog?.noteProgress(0.1);
    expect(onTimeout).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });

  it("re-arms on advancing progress before commit and still times out if progress stalls", () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const onTimeout = vi.fn();
    const watchdog = createAndroidWebViewLoadWatchdog(
      "android",
      "http://host/large.html",
      onTimeout,
    );

    vi.advanceTimersByTime(ANDROID_WEBVIEW_LOAD_TIMEOUT_MS - 1_000);
    watchdog?.noteProgress(0.25);
    vi.advanceTimersByTime(ANDROID_WEBVIEW_LOAD_TIMEOUT_MS - 1_000);
    watchdog?.noteProgress(0.6);
    vi.advanceTimersByTime(ANDROID_WEBVIEW_LOAD_TIMEOUT_MS - 1);
    expect(onTimeout).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });

  it("disarms once the main document commits and ignores unrelated URLs", () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const onTimeout = vi.fn();
    const watchdog = createAndroidWebViewLoadWatchdog(
      "android",
      "http://host/page.html",
      onTimeout,
    );

    expect(watchdog?.noteCommit("about:blank")).toBe(false);
    vi.advanceTimersByTime(ANDROID_WEBVIEW_LOAD_TIMEOUT_MS - 1);
    expect(onTimeout).not.toHaveBeenCalled();

    expect(watchdog?.noteCommit("http://host/page.html#t3-theme=dark")).toBe(true);
    expect(watchdog?.noteCommit("http://host/page.html#t3-theme=dark")).toBe(false);
    vi.advanceTimersByTime(ANDROID_WEBVIEW_LOAD_TIMEOUT_MS * 3);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it("returns null off Android, for non-HTTP URLs, or when loaded, and cancels on stop", () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const onTimeout = vi.fn();
    expect(createAndroidWebViewLoadWatchdog("ios", "http://host/page.html", onTimeout)).toBeNull();
    expect(createAndroidWebViewLoadWatchdog("android", null, onTimeout)).toBeNull();
    expect(
      createAndroidWebViewLoadWatchdog("android", "file:///tmp/page.html", onTimeout),
    ).toBeNull();

    const watchdog = createAndroidWebViewLoadWatchdog(
      "android",
      "http://host/page.html",
      onTimeout,
    );
    watchdog?.stop();
    vi.advanceTimersByTime(ANDROID_WEBVIEW_LOAD_TIMEOUT_MS);
    expect(onTimeout).not.toHaveBeenCalled();
  });
});

describe("refreshAssetUrlWithTimeout", () => {
  it("resolves the refreshed URL when the host answers in time", async () => {
    const result = await refreshAssetUrlWithTimeout(async () => "http://host/fresh.html");
    expect(result).toBe("http://host/fresh.html");
  });

  it("aborts and resolves null when an unresponsive host stalls past the deadline", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });

    let aborted = false;
    const pending = refreshAssetUrlWithTimeout(
      (signal) =>
        new Promise<string | null>(() => {
          signal.addEventListener("abort", () => {
            aborted = true;
          });
        }),
    );

    vi.advanceTimersByTime(ASSET_URL_REFRESH_TIMEOUT_MS);
    await expect(pending).resolves.toBeNull();
    expect(aborted).toBe(true);
  });

  it("aborts and resolves null when the caller signal aborts or refresh rejects", async () => {
    const controller = new AbortController();
    let aborted = false;
    const pending = refreshAssetUrlWithTimeout(
      (signal) =>
        new Promise<string | null>(() => {
          signal.addEventListener("abort", () => {
            aborted = true;
          });
        }),
      { signal: controller.signal },
    );
    controller.abort();
    await expect(pending).resolves.toBeNull();
    expect(aborted).toBe(true);

    await expect(
      refreshAssetUrlWithTimeout(async () => {
        throw new Error("rpc failed");
      }),
    ).resolves.toBeNull();
  });
});
