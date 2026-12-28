import type { StudioHostConnection } from "./studioHost";
import { changeClickPoint, changedRegion, type StudioFrameGrid } from "./studioAgentCursor.logic";

/** The agent cursor over one Studio scope, as the capture side sees it. */
export interface StudioAgentCursorOverlay {
  /** The app is on screen at this CSS size, and motion is allowed; null when it isn't. */
  readonly visibleSize: () => { readonly width: number; readonly height: number } | null;
  /** Glides to `point` (CSS px over the app) and clicks there. */
  readonly clickAt: (point: { readonly x: number; readonly y: number }) => void;
}

/** The agent cursor's captures for one request in a scope. */
export interface StudioAgentCursorCommand {
  /** Takes a baseline frame in the background if the scope has none; for any request. */
  readonly prime: () => void;
  /**
   * The frame to compare a command against: the scope's last one at any age, else a fresh
   * capture that may hold the command up by at most the before-budget.
   */
  readonly before: () => Promise<StudioFrameGrid | null>;
  /** Runs after the command's response has gone back; never awaited by the response path. */
  readonly after: (before: StudioFrameGrid | null) => void;
}

/** The app frame's connection; a new one means the app reloaded and old frames no longer apply. */
export type StudioAppConnection = Pick<StudioHostConnection, "request">;

export interface StudioAgentCursorCaptureDeps {
  readonly decode: (pngBase64: string) => Promise<StudioFrameGrid | null>;
}

/** The most a "before" capture may hold a command up; past it the diff is skipped. */
export const BEFORE_BUDGET_MS = 150;
const SCREENSHOT_TIMEOUT_MS = 5000;
/** Lets the app paint the command's result before the "after" frame. */
const AFTER_DELAY_MS = 50;

/** `ui.screenshot { data: true }` keys, as the server's studio tools read them. */
const PNG_KEYS = ["base64", "pngBase64", "png_base64", "png", "data"] as const;

function screenshotPng(raw: unknown): string | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  for (const key of PNG_KEYS) {
    const value = (raw as Readonly<Record<string, unknown>>)[key];
    if (typeof value === "string") return value.replace(/^data:image\/png;base64,/, "");
  }
  return undefined;
}

interface ScopeState {
  readonly overlay: StudioAgentCursorOverlay;
  frame: { readonly grid: StudioFrameGrid; readonly connection: StudioAppConnection } | null;
  /** The one capture this scope may have running. */
  inflight: Promise<StudioFrameGrid | null> | null;
}

const sleep = (ms: number) => new Promise<null>((resolve) => setTimeout(() => resolve(null), ms));

export function createStudioAgentCursorCaptures(deps: StudioAgentCursorCaptureDeps) {
  const scopes = new Map<string, ScopeState>();

  const capture = (state: ScopeState, connection: StudioAppConnection) => {
    const run = (async () => {
      try {
        const raw = await connection.request(
          "ui.screenshot",
          { data: true },
          SCREENSHOT_TIMEOUT_MS,
        );
        const png = screenshotPng(raw);
        return png === undefined ? null : await deps.decode(png);
      } catch {
        return null;
      }
    })();
    state.inflight = run;
    void run.then(() => {
      if (state.inflight === run) state.inflight = null;
    });
    return run;
  };

  return {
    /** Registers the overlay of `scope`; unregistering drops its frame. */
    register(scope: string, overlay: StudioAgentCursorOverlay): () => void {
      const state: ScopeState = { overlay, frame: null, inflight: null };
      scopes.set(scope, state);
      return () => {
        if (scopes.get(scope) === state) scopes.delete(scope);
      };
    },

    /** The cursor's captures for a request in `scope`, or null when nothing would show it. */
    request(scope: string, connection: StudioAppConnection): StudioAgentCursorCommand | null {
      const state = scopes.get(scope);
      if (state === undefined || state.overlay.visibleSize() === null) return null;
      if (state.frame !== null && state.frame.connection !== connection) state.frame = null;
      const live = () => scopes.get(scope) === state;
      const keep = (grid: StudioFrameGrid | null) => {
        if (grid !== null && live()) state.frame = { grid, connection };
      };
      return {
        prime: () => {
          if (state.frame === null && state.inflight === null) {
            void capture(state, connection).then((grid) => {
              if (state.frame === null) keep(grid);
            });
          }
        },
        before: async () => {
          if (state.frame !== null) return state.frame.grid;
          const shot = state.inflight ?? capture(state, connection);
          // A capture that misses the budget may show the command's result: not a "before".
          return Promise.race([shot, sleep(BEFORE_BUDGET_MS)]);
        },
        after: (before) => {
          void (async () => {
            await sleep(AFTER_DELAY_MS);
            await state.inflight;
            if (!live() || state.overlay.visibleSize() === null) return;
            const grid = await capture(state, connection);
            if (grid === null || !live()) return;
            keep(grid);
            const size = state.overlay.visibleSize();
            const region = before === null ? null : changedRegion(before, grid);
            if (size === null || region === null) return;
            state.overlay.clickAt(changeClickPoint(region, size.width, size.height));
          })();
        },
      };
    },
  };
}

/** Decodes a PNG and shrinks it to a grid about 160 cells wide. */
async function decodeFrameGrid(pngBase64: string): Promise<StudioFrameGrid | null> {
  const bytes = Uint8Array.from(atob(pngBase64), (char) => char.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
  const width = Math.min(160, bitmap.width);
  const height = Math.max(1, Math.round((bitmap.height * width) / Math.max(1, bitmap.width)));
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d");
  if (context === null || width < 1) {
    bitmap.close();
    return null;
  }
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  return { width, height, data: context.getImageData(0, 0, width, height).data };
}

export const studioAgentCursorCaptures = createStudioAgentCursorCaptures({
  decode: decodeFrameGrid,
});
