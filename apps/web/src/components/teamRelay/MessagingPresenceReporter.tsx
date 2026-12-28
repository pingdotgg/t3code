import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useEffectEvent } from "react";

import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import { teamRelayChatEnvironmentIdAtom } from "./teamRelayAvailability";

/** At most one report a minute: the server counts ten quiet minutes as away. */
const ACTIVITY_REPORT_MS = 60_000;
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "focus", "visibilitychange"] as const;

/**
 * Tells the Messaging server the person is here, so others see them online rather than away.
 * Only input while the window is visible counts; a hidden or sleeping window says nothing.
 */
export function MessagingPresenceReporter() {
  const environmentId = useAtomValue(teamRelayChatEnvironmentIdAtom);
  return environmentId === null ? null : (
    <Reporter key={environmentId} environmentId={environmentId} />
  );
}

function Reporter({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const report = useAtomCommand(teamRelayEnvironment.chatAction, {
    label: "Messaging presence",
    reportFailure: false,
  });
  const onActivity = useEffectEvent(() => {
    if (document.visibilityState !== "visible") return;
    void report({ environmentId, input: { _tag: "reportActivity" } });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Window input is the only signal that the person is at this client.
  useEffect(() => {
    let last = 0;
    const listener = () => {
      const now = Date.now();
      if (now - last < ACTIVITY_REPORT_MS) return;
      last = now;
      onActivity();
    };
    listener();
    for (const name of ACTIVITY_EVENTS) window.addEventListener(name, listener, { passive: true });
    return () => {
      for (const name of ACTIVITY_EVENTS) window.removeEventListener(name, listener);
    };
  }, []);
  return null;
}
