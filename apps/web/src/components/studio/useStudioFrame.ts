import type { StudioAppId } from "@t3tools/contracts/studio";
import { type RefObject, useEffect, useInsertionEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { registerStudioConnection } from "./studioConnections";
import { studioAppStorage } from "./studioAppStorage";
import { createStudioFrameSession, type StudioFrameForwardedEvents } from "./studioFrameSession";
import { createStudioFrameNonce, type StudioHostConnection } from "./studioHost";
import {
  INITIAL_STUDIO_FRAME_STATE,
  studioFrameStatus,
  type StudioFrameState,
} from "./studioPanelModel";

/**
 * The live connection to one mounted app frame: what the app has said so far, and its entry in
 * the window's Studio connections, kept current for agent control.
 */
export function useStudioFrame(input: {
  readonly scope: string;
  readonly appId: StudioAppId;
  readonly documentPath: string | null;
  readonly view: Window;
}): {
  readonly state: StudioFrameState;
  readonly connection: StudioHostConnection | null;
  /** The frame's secret for its URL fragment; fixed for the frame's life, so reloads keep it. */
  readonly nonce: string;
  /** Ref for the frame element: connects when it mounts, follows its page loads, and disposes when it goes. */
  readonly frameRef: (frame: HTMLIFrameElement | null) => (() => void) | undefined;
  /** Handlers the frame's events also go to; set with useStudioFrameForwarding. */
  readonly forwardedRef: RefObject<StudioFrameForwardedEvents>;
} {
  const { scope, appId, documentPath, view } = input;
  const [nonce] = useState(createStudioFrameNonce);
  const [state, setState] = useState<StudioFrameState>(INITIAL_STUDIO_FRAME_STATE);
  const [connection, setConnection] = useState<StudioHostConnection | null>(null);
  const forwardedRef = useRef<StudioFrameForwardedEvents>({});
  const registrationRef = useRef<{ readonly scope: string; readonly unregister: () => void }>(null);

  const frameRef = useStableCallback((frame: HTMLIFrameElement | null) => {
    if (!frame) return undefined;
    const session = createStudioFrameSession({
      frame,
      view,
      nonce,
      // The frame is keyed by its URL, so it hosts one app for its life.
      storage: studioAppStorage(appId),
      events: {
        save: (file) => forwardedRef.current.save?.(file),
        handoff: (file) => forwardedRef.current.handoff?.(file),
        failed: (error, id) => forwardedRef.current.failed?.(error, id),
      },
      onChange: (snapshot) => {
        setConnection(snapshot.connection);
        setState(snapshot.state);
      },
    });
    frame.addEventListener("load", session.load);
    return () => {
      frame.removeEventListener("load", session.load);
      session.dispose();
      setConnection(null);
    };
  });

  // Replaces the entry in place on every status change, so watchers never see the scope empty.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes this frame's status to the window's Studio connections for agent control
  useEffect(() => {
    if (!connection) return;
    registrationRef.current = {
      scope,
      unregister: registerStudioConnection(scope, {
        connection,
        status: studioFrameStatus({ appId, documentPath, frame: state }),
        apiSettled: state.api !== null,
      }),
    };
  }, [connection, scope, appId, documentPath, state]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- removes this frame from the window's Studio connections when it goes
  useEffect(() => {
    if (!connection) return;
    return () => {
      const registration = registrationRef.current;
      if (registration?.scope !== scope) return;
      registration.unregister();
      registrationRef.current = null;
    };
  }, [connection, scope]);

  return {
    state,
    connection,
    nonce,
    frameRef,
    forwardedRef,
  };
}

/** Sends the frame's save, hand-off and failure events on to the latest handlers given here. */
export function useStudioFrameForwarding(
  forwardedRef: RefObject<StudioFrameForwardedEvents>,
  events: StudioFrameForwardedEvents,
): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the frame's stable event handlers read the latest handlers from this ref
  useInsertionEffect(() => {
    forwardedRef.current = events;
  });
}
