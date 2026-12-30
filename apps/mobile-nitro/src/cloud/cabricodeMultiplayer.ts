import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { createMultiplayerAtoms } from "@t3tools/client-runtime/state/cabricodeMultiplayer";
import { Platform } from "nitro-ui-core";

import { relayAtomRuntime } from "../connection/runtime.ts";
import { currentAppState, onAppStateChange } from "../platform/deviceSignals.ts";
import { composerDraftsAtom } from "../state/composerDrafts.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { RELAY_URL } from "./config.ts";

export const {
  participantsAtom: threadParticipantsAtom,
  recipientsAtom: handoffRecipientsAtom,
  handoffsAtom,
  newHandoffCountAtom,
  send: sendHandoff,
  setStatus: setHandoffStatus,
  remove: deleteHandoff,
} = createMultiplayerAtoms(relayAtomRuntime, {
  label: "nitro:cabricode",
  relayUrl: () => RELAY_URL,
  presence: {
    isVisible: () => currentAppState() !== "background",
    onVisibleChange: (listener) => onAppStateChange(listener),
    draftText: (thread) =>
      appAtomRegistry.get(composerDraftsAtom)[scopedThreadKey(thread)]?.text ?? "",
    onDraftsChange: (listener) => appAtomRegistry.subscribe(composerDraftsAtom, listener),
    deviceLabel: () => (Platform.OS === "ios" ? "iOS" : "Android"),
  },
});
