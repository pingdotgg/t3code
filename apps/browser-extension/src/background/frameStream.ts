import type { BrowserApi } from "../shared/browserApi.ts";
import type { BridgeFrame, ViewerStateMessage } from "../shared/protocol.ts";
import { jpegSize } from "../shared/image.ts";
import { stripDataUrlPrefix } from "../shared/values.ts";

const DEFAULT_THROTTLE_MS = 350;
const DEFAULT_QUALITY = 70;
const MAX_FRAME_BASE64_CHARS = 7 * 1024 * 1024;

export interface FrameStreamOptions {
  readonly api: BrowserApi;
  readonly resolveBrowserTab: (threadId: string, tabId: string) => number | undefined;
  readonly isPaused: () => boolean;
  readonly sendFrame: (frame: BridgeFrame) => void;
  readonly canCaptureTab?: (threadId: string, tabId: string) => Promise<boolean> | boolean;
  readonly throttleMs?: number;
  readonly maxFrameChars?: number;
}

interface ViewerState {
  activeViewers: number;
  paused: boolean;
  maxWidth: number;
  maxHeight: number;
  quality: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  capturing: boolean;
  queued: boolean;
}

const keyOf = (threadId: string, tabId: string) => `${threadId}\u0000${tabId}`;

/**
 * Streams JPEG frames only while somebody is watching. With no active viewer, or while the
 * viewer or kill switch is paused, it schedules no timer and calls no capture API at all.
 */
export class FrameStream {
  private readonly options: FrameStreamOptions;
  private readonly states = new Map<string, ViewerState>();
  private readonly throttleMs: number;
  private readonly maxFrameChars: number;

  constructor(options: FrameStreamOptions) {
    this.options = options;
    this.throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
    this.maxFrameChars = options.maxFrameChars ?? MAX_FRAME_BASE64_CHARS;
  }

  setViewerState(message: ViewerStateMessage): void {
    const key = keyOf(message.threadId, message.tabId);
    const previous = this.states.get(key);
    const activeViewers = Math.max(0, Math.round(message.activeViewers));
    const paused = message.paused;
    const maxWidth = Math.max(1, Math.round(message.maxWidth));
    const maxHeight = Math.max(1, Math.round(message.maxHeight));
    const quality = Math.min(100, Math.max(1, Math.round(message.quality)));
    if (previous !== undefined) {
      const wasCapturable = this.canCapture(previous);
      previous.activeViewers = activeViewers;
      previous.paused = paused;
      previous.maxWidth = maxWidth;
      previous.maxHeight = maxHeight;
      previous.quality = quality;
      if (!this.canCapture(previous)) {
        this.cancel(previous);
        return;
      }
      if (!wasCapturable) this.schedule(message.threadId, message.tabId, previous);
      return;
    }
    const state: ViewerState = {
      activeViewers,
      paused,
      maxWidth,
      maxHeight,
      quality,
      timer: undefined,
      capturing: false,
      queued: false,
    };
    this.states.set(key, state);
    if (!this.canCapture(state)) {
      this.cancel(state);
      return;
    }
    this.schedule(message.threadId, message.tabId, state);
  }

  requestCapture(threadId: string, tabId: string): void {
    const state = this.states.get(keyOf(threadId, tabId));
    if (state === undefined) return;
    if (!this.canCapture(state)) {
      this.cancel(state);
      return;
    }
    if (state.capturing) {
      state.queued = true;
      return;
    }
    this.schedule(threadId, tabId, state);
  }

  release(threadId: string, tabId: string): void {
    const key = keyOf(threadId, tabId);
    const state = this.states.get(key);
    if (state !== undefined) this.cancel(state);
    this.states.delete(key);
  }

  /** The kill switch cancels queued captures but keeps viewer bounds for when it is lifted. */
  suspend(): void {
    for (const state of this.states.values()) this.cancel(state);
  }

  stop(): void {
    for (const state of this.states.values()) this.cancel(state);
    this.states.clear();
  }

  private canCapture(state: ViewerState): boolean {
    return state.activeViewers > 0 && !state.paused && !this.options.isPaused();
  }

  private cancel(state: ViewerState): void {
    if (state.timer !== undefined) clearTimeout(state.timer);
    state.timer = undefined;
    state.queued = false;
  }

  private schedule(threadId: string, tabId: string, state: ViewerState): void {
    if (state.timer !== undefined) return;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      void this.flush(threadId, tabId, state);
    }, this.throttleMs);
  }

  private async canCaptureTab(threadId: string, tabId: string): Promise<boolean> {
    const check = this.options.canCaptureTab;
    if (check === undefined) return true;
    try {
      return await check(threadId, tabId);
    } catch {
      return false;
    }
  }

  private async flush(threadId: string, tabId: string, state: ViewerState): Promise<void> {
    if (!this.canCapture(state)) {
      this.cancel(state);
      return;
    }
    const browserTabId = this.options.resolveBrowserTab(threadId, tabId);
    if (browserTabId === undefined) return;
    const key = keyOf(threadId, tabId);
    const isCurrent = () => this.states.get(key) === state && this.canCapture(state);
    state.capturing = true;
    state.queued = false;
    try {
      if (!(await this.canCaptureTab(threadId, tabId)) || !isCurrent()) {
        this.cancel(state);
        return;
      }
      let data = await this.capture(browserTabId, state.quality);
      if (data === null) {
        const warmup = this.options.api.tabs.warmup;
        if (warmup !== undefined) {
          await warmup.call(this.options.api.tabs, browserTabId).catch(() => undefined);
        }
        if (!isCurrent() || !(await this.canCaptureTab(threadId, tabId)) || !isCurrent()) return;
        data = await this.capture(browserTabId, state.quality);
      }
      if (
        data !== null &&
        isCurrent() &&
        (await this.canCaptureTab(threadId, tabId)) &&
        isCurrent()
      ) {
        this.deliver(threadId, tabId, data, state);
      }
    } finally {
      state.capturing = false;
      if (state.queued && isCurrent()) this.schedule(threadId, tabId, state);
    }
  }

  private async capture(browserTabId: number, quality: number): Promise<string | null> {
    if (typeof this.options.api.tabs.captureTab !== "function") return null;
    try {
      const dataUrl = await this.options.api.tabs.captureTab(browserTabId, {
        format: "jpeg",
        quality,
      });
      return typeof dataUrl === "string" && dataUrl.length > 0 ? dataUrl : null;
    } catch {
      return null;
    }
  }

  private deliver(threadId: string, tabId: string, dataUrl: string, state: ViewerState): void {
    const data = stripDataUrlPrefix(dataUrl);
    if (data.length > this.maxFrameChars) return;
    const size = jpegSize(data) ?? { width: state.maxWidth, height: state.maxHeight };
    this.options.sendFrame({
      type: "bridge.frame",
      threadId,
      tabId,
      mimeType: "image/jpeg",
      data,
      width: Math.max(1, Math.round(size.width)),
      height: Math.max(1, Math.round(size.height)),
    });
  }
}

export const defaultViewerQuality = DEFAULT_QUALITY;
