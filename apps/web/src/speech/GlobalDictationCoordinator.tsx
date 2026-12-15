import { useEffect } from "react";
import { msg, useMessages, type M } from "gt-react";
import { resolveVoiceInputState } from "@t3tools/client-runtime/voice-input";
import type { DesktopGlobalDictationEvent } from "@t3tools/contracts";
import { toastManager } from "../components/ui/toast";
import { useClientSettings, useClientSettingsHydrated } from "../hooks/useSettings";
import { useStableCallback } from "../hooks/useStableCallback";
import { useVoiceTranscriptionDestination } from "./useEnvironmentSpeechInput";
import {
  hasActiveVoiceInputMatching,
  useRetainedVoiceInputSession,
  type VoiceInputSession,
  type VoiceRecordingContext,
} from "./voiceInputSession";

import {
  setGlobalDictationPermissions,
  startGlobalDictationPermissionChecks,
} from "./globalDictationPermissions";

function listenForGlobalDictation(
  m: M,
  reportError: (error: unknown) => void,
  session: VoiceInputSession | null,
  readContext: () => VoiceRecordingContext,
  subscribe: (listener: (event: DesktopGlobalDictationEvent) => void) => () => void,
  finish: (id: string, text: string | null) => Promise<void>,
) {
  let active: { id: string; ownerKey: string; text: string | null; released: boolean } | null =
    null;
  const reply = (id: string, text: string | null) => void finish(id, text).catch(reportError);
  function settle(cancel: boolean) {
    if (!active) return;
    const current = active;
    active = null;
    if (cancel && session?.ownerKey === current.ownerKey) session.cancel();
    reply(current.id, cancel ? null : current.text);
    current.text = null;
  }

  const unsubscribeSession = session?.subscribe(() => {
    // start() publishes the target before changing phase. Inspect the settled snapshot.
    const current = active;
    queueMicrotask(() => {
      if (!current || active !== current) return;
      if (session.ownerKey !== current.ownerKey) return settle(true);
      if (session.state.phase === "error") {
        reportError(resolveVoiceInputState(session.state, m).error);
        settle(true);
      } else if (session.state.phase === "idle") {
        if (current.released || current.text === null) settle(false);
      }
    });
  });
  const unsubscribe = subscribe((event) => {
    if (event.type === "permissions") {
      setGlobalDictationPermissions({
        accessibility: event.accessibility,
        inputMonitoring: event.inputMonitoring,
      });
      return;
    }
    if (event.type === "error") {
      settle(true);
      reportError(event.message);
    } else if (event.type === "stop") {
      if (active?.id !== event.id || !session) return;
      active.released = true;
      if (session.state.phase === "idle") settle(false);
      else if (session.state.phase === "preparing") settle(true);
      else if (session.state.phase === "recording") {
        const current = active;
        void session.stop().catch((error: unknown) => {
          if (active !== current) return;
          reportError(error);
          settle(true);
        });
      }
    } else {
      if (active?.id === event.id) return;
      if (!session || active || hasActiveVoiceInputMatching(() => true)) {
        reportError(
          session
            ? m(msg("Another voice recording is already active."))
            : m(msg("Choose an available transcription destination in Settings → Voice.")),
        );
        reply(event.id, null);
        return;
      }
      const current = {
        id: event.id,
        ownerKey: `global-dictation:${event.id}`,
        text: null as string | null,
        released: false,
      };
      active = current;
      void session
        .start({
          ownerKey: current.ownerKey,
          label: m(msg("Global dictation")),
          persistent: false,
          open: null,
          readDraft: () =>
            active === current ? { text: "", selection: { start: 0, end: 0 } } : null,
          commitDraft: (text) => {
            if (active === current) current.text = text;
          },
          readContext,
        })
        .catch((error: unknown) => {
          if (active === current) {
            reportError(error);
            settle(true);
          }
        });
    }
  });
  return () => {
    unsubscribe();
    unsubscribeSession?.();
    settle(true);
  };
}

export function GlobalDictationCoordinator() {
  const m = useStableCallback(useMessages());
  const reportError = useStableCallback((error: unknown) => {
    toastManager.add({
      type: "error",
      title: m(msg("Global dictation")),
      description: error instanceof Error ? error.message : String(error),
    });
  });
  const settings = useClientSettings();
  const hydrated = useClientSettingsHydrated();
  const destination = useVoiceTranscriptionDestination();
  const enabled = hydrated && settings.globalDictationEnabled;
  const { destinationSession } = useRetainedVoiceInputSession({
    ...destination,
    grantId: enabled ? destination.grantId : null,
  });
  const session = destination.grantId ? destinationSession : null;
  const readContext = useStableCallback((): VoiceRecordingContext => ({
    environmentId: null,
    projectName: null,
    projectWords: [],
    clientSettings: settings,
    cleanup: false,
    cleanupPrepared: null,
    partialText: false,
  }));
  const bridge = window.desktopBridge;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes the current transcription session to desktop shortcut events
  useEffect(() => {
    if (!enabled || !bridge?.onGlobalDictationEvent || !bridge.finishGlobalDictation) return;
    return listenForGlobalDictation(
      m,
      reportError,
      session,
      readContext,
      bridge.onGlobalDictationEvent,
      bridge.finishGlobalDictation,
    );
  }, [enabled, bridge, session, readContext, m, reportError]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts and stops the macOS helper with the saved preference
  useEffect(() => {
    if (!hydrated || !bridge?.setGlobalDictationEnabled) return;
    if (!enabled) {
      void bridge.setGlobalDictationEnabled(false).catch(reportError);
      return;
    }
    const stopChecks = startGlobalDictationPermissionChecks(
      () => bridge.setGlobalDictationEnabled!(true),
      reportError,
    );
    return () => {
      stopChecks();
      void bridge.setGlobalDictationEnabled?.(false).catch(reportError);
    };
  }, [hydrated, enabled, bridge, reportError]);
  return null;
}
