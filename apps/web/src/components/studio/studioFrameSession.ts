import {
  connectStudioHost,
  type StudioHostConnection,
  type StudioHostEvents,
  type StudioHostStorage,
} from "./studioHost";
import { INITIAL_STUDIO_FRAME_STATE, type StudioFrameState } from "./studioPanelModel";

/** How long after the page API answers a missing `ready` counts as no host bridge. */
const FILES_SETTLE_MS = 3_000;

export type StudioFrameForwardedEvents = Pick<StudioHostEvents, "save" | "handoff" | "failed">;

export interface StudioFrameSnapshot {
  readonly state: StudioFrameState;
  readonly connection: StudioHostConnection;
}

/**
 * One app frame across its page loads; each page gets a fresh connection and state. The relay's
 * `hello` resets, since a reloaded app can be `ready` before `load` fires; a page that loads
 * without a hello (navigated elsewhere) is reset at `load`, so nothing more goes to it.
 */
export function createStudioFrameSession(input: {
  readonly frame: HTMLIFrameElement;
  readonly view: Window;
  readonly nonce: string;
  readonly storage?: StudioHostStorage;
  readonly events: StudioFrameForwardedEvents;
  readonly onChange: (snapshot: StudioFrameSnapshot) => void;
}): { readonly load: () => void; readonly dispose: () => void } {
  let state = INITIAL_STUDIO_FRAME_STATE;
  let connection: StudioHostConnection | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let helloSinceLoad = false;

  const emit = () => {
    if (connection) input.onChange({ state, connection });
  };

  const update = (next: StudioFrameState) => {
    if (next === state) return;
    state = next;
    emit();
  };

  const clearSettleTimer = () => {
    if (settleTimer !== null) clearTimeout(settleTimer);
    settleTimer = null;
  };

  const connect = () => {
    connection?.dispose();
    clearSettleTimer();
    connection = connectStudioHost({
      frame: input.frame,
      view: input.view,
      nonce: input.nonce,
      ...(input.storage ? { storage: input.storage } : {}),
      events: {
        hello: () => {
          helloSinceLoad = true;
          connect();
        },
        ready: () => update({ ...state, ready: true, failure: null }),
        dirty: (dirty) => update(state.dirty === dirty ? state : { ...state, dirty }),
        api: (available) => {
          update({ ...state, api: available });
          clearSettleTimer();
          settleTimer = setTimeout(() => {
            settleTimer = null;
            update({ ...state, filesSettled: true });
          }, FILES_SETTLE_MS);
        },
        failed: (error, id) => {
          if (!state.ready) update({ ...state, failure: error });
          input.events.failed?.(error, id);
        },
        save: (file) => input.events.save?.(file),
        handoff: (file) => input.events.handoff?.(file),
      },
    });
    state = INITIAL_STUDIO_FRAME_STATE;
    emit();
  };

  connect();

  return {
    load: () => {
      if (!helloSinceLoad) connect();
      helloSinceLoad = false;
      update(state.loaded ? state : { ...state, loaded: true });
    },
    dispose: () => {
      clearSettleTimer();
      connection?.dispose();
    },
  };
}
