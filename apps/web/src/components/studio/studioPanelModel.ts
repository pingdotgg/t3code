import { environmentEndpointUrl } from "@t3tools/client-runtime/environment";
import type { StudioApp, StudioAppId } from "@t3tools/contracts/studio";

import type { StudioFrameStatus } from "./studioConnections";

/**
 * The page of an installed app. `hub` names the origin the relay answers; the app's own flags,
 * such as FigCraft's `control`, go on as bare query flags. The nonce goes in the fragment, which
 * the server never sees.
 */
export function studioFrameUrl(input: {
  readonly httpBaseUrl: string;
  readonly basePath: string;
  readonly hubOrigin: string;
  readonly urlFlags?: ReadonlyArray<string> | undefined;
  readonly nonce: string;
}): string {
  const url = new URL(environmentEndpointUrl(input.httpBaseUrl, `${input.basePath}index.html`));
  url.search = [`hub=${encodeURIComponent(input.hubOrigin)}`, ...(input.urlFlags ?? [])].join("&");
  url.hash = `studio-nonce=${input.nonce}`;
  return url.toString();
}

/** What the mounted app has told the panel so far. */
export interface StudioFrameState {
  /** The page finished loading. */
  readonly loaded: boolean;
  /** The app took the host bridge. */
  readonly ready: boolean;
  /** The relay's page API watch answered; null until it does. */
  readonly api: boolean | null;
  /** Long enough after the API answer that a missing `ready` means no host bridge. */
  readonly filesSettled: boolean;
  readonly dirty: boolean;
  /** A failure the app reported before it was ready. */
  readonly failure: string | null;
}

export const INITIAL_STUDIO_FRAME_STATE: StudioFrameState = {
  loaded: false,
  ready: false,
  api: null,
  filesSettled: false,
  dirty: false,
  failure: null,
};

export type StudioFramePhase = "loading" | "failed" | "running";

export function studioFramePhase(state: StudioFrameState): StudioFramePhase {
  if (state.ready) return "running";
  if (state.failure !== null) return "failed";
  // An app without host bridge or page API never says it is up; its page loading is all there is.
  return state.api !== null || state.loaded ? "running" : "loading";
}

/** Gaps of the open app version that are known by now; unknown ones stay false. */
export function studioCapabilityGaps(state: StudioFrameState): {
  readonly files: boolean;
  readonly api: boolean;
} {
  return {
    files: !state.ready && state.api !== null && state.filesSettled,
    api: state.api === false,
  };
}

export function studioFrameStatus(input: {
  readonly appId: StudioAppId;
  readonly documentPath: string | null;
  readonly frame: StudioFrameState;
}): StudioFrameStatus {
  return {
    appId: input.appId,
    documentPath: input.documentPath,
    dirty: input.frame.dirty,
    files: input.frame.ready,
    api: input.frame.api === true,
  };
}

/** Initial of an app's name, for its switcher mark. */
export const studioAppInitial = (app: StudioApp): string => app.name.charAt(0).toUpperCase();
