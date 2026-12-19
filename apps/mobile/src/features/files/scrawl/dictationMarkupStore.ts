import type { VoiceInputPhase } from "@t3tools/client-runtime/voice-input";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useSyncExternalStore } from "react";

import { uuidv4 } from "../../../lib/uuid";
import { releaseScrawlCapture } from "./ScrawlCanvas";
import { MAX_MARKS } from "./scrawlInk";
import type {
  DictationMarkupScreen,
  DictationMarkupStroke,
  DictationMarkupTile,
  MarkupInkTool,
} from "./dictationMarkup";

export interface DictationMarkupMosaicCapture {
  readonly uri: string;
  readonly sizeBytes: number;
}

export interface DictationMarkupMosaicJob {
  readonly id: string;
  readonly tiles: ReadonlyArray<DictationMarkupTile>;
  readonly resolve: (capture: DictationMarkupMosaicCapture) => void;
  readonly reject: (error: unknown) => void;
}

export interface DictationMarkupState {
  readonly ownerKey: string | null;
  readonly origin: ScopedThreadRef | null;
  readonly captureFailed: boolean;
  readonly activeTool: MarkupInkTool | null;
  readonly canvasBottom: number;
  readonly canCapture: boolean;
  readonly screens: ReadonlyArray<DictationMarkupScreen>;
  readonly strokes: ReadonlyArray<DictationMarkupStroke>;
  readonly mosaicJob: DictationMarkupMosaicJob | null;
}

const INITIAL_STATE: DictationMarkupState = {
  ownerKey: null,
  origin: null,
  captureFailed: false,
  activeTool: null,
  canvasBottom: 0,
  canCapture: false,
  screens: [],
  strokes: [],
  mosaicJob: null,
};

export class DictationMarkupStore {
  private state: DictationMarkupState = INITIAL_STATE;
  private readonly listeners = new Set<() => void>();
  private readonly ownedScreenUris = new Set<string>();
  private readonly pendingCaptures = new Map<string, Set<Promise<unknown>>>();
  private nextStrokeId = 0;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): DictationMarkupState => this.state;

  setCanCapture(canCapture: boolean): void {
    if (this.state.canCapture === canCapture) return;
    this.publish({ ...this.state, canCapture });
  }

  beginSession(ownerKey: string, origin: ScopedThreadRef): void {
    this.releaseAllScreens();
    this.pendingCaptures.clear();
    this.rejectMosaicJob(new Error("Markup session restarted"));
    this.publish({
      ...this.state,
      ownerKey,
      origin: { ...origin },
      captureFailed: false,
      activeTool: null,
      canvasBottom: 0,
      screens: [],
      strokes: [],
      mosaicJob: null,
    });
  }

  failCapture(origin: ScopedThreadRef | null): void {
    if (!origin || this.state.origin !== origin) return;
    this.publish({ ...this.state, captureFailed: true, activeTool: null, canvasBottom: 0 });
  }

  trackPendingCapture(ownerKey: string, promise: Promise<unknown>): void {
    if (this.state.ownerKey !== ownerKey) return;
    let set = this.pendingCaptures.get(ownerKey);
    if (!set) {
      set = new Set();
      this.pendingCaptures.set(ownerKey, set);
    }
    const { origin } = this.state;
    const tracked = promise.catch(() => this.failCapture(origin));
    set.add(tracked);
    void tracked.finally(() => {
      const current = this.pendingCaptures.get(ownerKey);
      current?.delete(tracked);
      if (current?.size === 0) this.pendingCaptures.delete(ownerKey);
    });
  }

  async waitForPendingCaptures(ownerKey: string): Promise<void> {
    while (this.state.ownerKey === ownerKey) {
      const pending = this.pendingCaptures.get(ownerKey);
      if (!pending || pending.size === 0) return;
      await Promise.all(pending);
    }
  }

  toggleTool(ownerKey: string, tool: MarkupInkTool, canvasBottom = 0): boolean {
    if (this.state.ownerKey !== ownerKey || !this.state.canCapture) return false;
    if (this.state.activeTool === tool) {
      this.publish({ ...this.state, activeTool: null, canvasBottom: 0 });
      return false;
    }
    this.publish({
      ...this.state,
      activeTool: tool,
      canvasBottom: Math.max(0, canvasBottom),
    });
    return true;
  }

  closeOverlay(): void {
    if (this.state.activeTool === null) return;
    this.publish({ ...this.state, activeTool: null, canvasBottom: 0 });
  }

  addScreen(screen: DictationMarkupScreen, ownerKey?: string): boolean {
    if (ownerKey !== undefined && this.state.ownerKey !== ownerKey) {
      releaseScrawlCapture(screen.uri);
      return false;
    }
    this.ownedScreenUris.add(screen.uri);
    this.publish({
      ...this.state,
      screens: [...this.state.screens, screen],
    });
    return true;
  }

  releaseUnusedScreen(screenId: string): void {
    if (this.state.strokes.some((stroke) => stroke.screenId === screenId)) return;
    const screen = this.state.screens.find((item) => item.id === screenId);
    if (!screen) return;
    if (this.ownedScreenUris.delete(screen.uri)) {
      releaseScrawlCapture(screen.uri);
    }
    this.publish({
      ...this.state,
      screens: this.state.screens.filter((item) => item.id !== screenId),
    });
  }

  addStroke(
    stroke: Omit<DictationMarkupStroke, "id">,
    ownerKey?: string,
  ): DictationMarkupStroke | null {
    if (ownerKey !== undefined && this.state.ownerKey !== ownerKey) return null;
    if (this.state.strokes.length >= MAX_MARKS) return null;
    const next: DictationMarkupStroke = { ...stroke, id: ++this.nextStrokeId };
    this.publish({
      ...this.state,
      captureFailed: false,
      strokes: [...this.state.strokes, next],
    });
    return next;
  }

  hasMarksForOwner(ownerKey: string | null): boolean {
    return ownerKey !== null && this.state.ownerKey === ownerKey && this.state.strokes.length > 0;
  }

  snapshotForOwner(ownerKey: string): {
    readonly screens: ReadonlyArray<DictationMarkupScreen>;
    readonly strokes: ReadonlyArray<DictationMarkupStroke>;
  } | null {
    if (this.state.ownerKey !== ownerKey || this.state.captureFailed)
      throw new Error("Markup capture unavailable");
    if (this.state.strokes.length === 0) return null;
    if (
      this.state.strokes.some(
        (stroke) => !this.state.screens.some((screen) => screen.id === stroke.screenId),
      )
    ) {
      throw new Error("Missing markup screen");
    }
    return {
      screens: this.state.screens,
      strokes: this.state.strokes,
    };
  }

  renderMosaic(
    tiles: ReadonlyArray<DictationMarkupTile>,
    signal?: AbortSignal,
  ): Promise<DictationMarkupMosaicCapture> {
    if (signal?.aborted) {
      return Promise.reject(new Error("Markup mosaic capture aborted"));
    }
    this.rejectMosaicJob(new Error("Superseded mosaic capture"));
    const { promise, resolve, reject } = Promise.withResolvers<DictationMarkupMosaicCapture>();
    const job: DictationMarkupMosaicJob = {
      id: uuidv4(),
      tiles,
      resolve,
      reject,
    };
    const onAbort = () => {
      if (this.state.mosaicJob === job) {
        this.publish({ ...this.state, mosaicJob: null });
      }
      reject(new Error("Markup mosaic capture aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    this.publish({ ...this.state, mosaicJob: job });
    return promise.finally(() => {
      signal?.removeEventListener("abort", onAbort);
      if (this.state.mosaicJob === job) {
        this.publish({ ...this.state, mosaicJob: null });
      }
    });
  }

  clearSession(ownerKey?: string): void {
    if (ownerKey !== undefined && this.state.ownerKey !== ownerKey) return;
    if (
      this.state.ownerKey === null &&
      this.state.activeTool === null &&
      this.state.screens.length === 0 &&
      this.state.strokes.length === 0 &&
      this.state.mosaicJob === null
    ) {
      return;
    }
    this.rejectMosaicJob(new Error("Markup session ended"));
    this.pendingCaptures.clear();
    this.releaseAllScreens();
    this.publish({
      ...this.state,
      ownerKey: null,
      origin: null,
      captureFailed: false,
      activeTool: null,
      canvasBottom: 0,
      screens: [],
      strokes: [],
      mosaicJob: null,
    });
  }

  private rejectMosaicJob(error: Error): void {
    const job = this.state.mosaicJob;
    if (!job) return;
    job.reject(error);
  }

  private releaseAllScreens(): void {
    for (const uri of this.ownedScreenUris) {
      releaseScrawlCapture(uri);
    }
    this.ownedScreenUris.clear();
  }

  private publish(next: DictationMarkupState): void {
    this.state = next;
    for (const listener of this.listeners) listener();
  }
}

export function createDictationMarkupStore() {
  return new DictationMarkupStore();
}

export const dictationMarkupStore = createDictationMarkupStore();

export function useDictationMarkupState(store = dictationMarkupStore): DictationMarkupState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

// Stop removes the ink surface immediately, but its last stroke may still need the masked frame.
export function useScrawlMasking(
  store: DictationMarkupStore,
  markup: DictationMarkupState,
  phase: VoiceInputPhase,
) {
  const { activeTool, origin, ownerKey } = markup;
  const finishing = phase === "transcribing" || phase === "post-processing";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release native privacy masks after the final capture and stroke have settled
  useEffect(() => {
    if (!finishing || !ownerKey || !activeTool) return;
    void store.waitForPendingCaptures(ownerKey).then(() => {
      if (store.getSnapshot().origin === origin) store.closeOverlay();
    });
  }, [activeTool, finishing, origin, ownerKey, store]);
  return activeTool !== null && (phase === "recording" || finishing);
}
