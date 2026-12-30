import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { createMultiplayerAtoms } from "@t3tools/client-runtime/state/cabricodeMultiplayer";
import * as Atom from "effect/reactivity/Atom";
import { AppState, Platform } from "react-native";

import { subscribeAppState } from "../../lib/appState";
import * as Runtime from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { composerDraftsAtom } from "../../state/use-composer-drafts";
import { resolveCloudPublicConfig } from "./publicConfig";

export const {
  participantsAtom: threadParticipantsAtom,
  recipientsAtom: handoffRecipientsAtom,
  handoffsAtom,
  newHandoffCountAtom,
  send: sendHandoff,
  setStatus: setHandoffStatus,
  remove: deleteHandoff,
} = createMultiplayerAtoms(Atom.runtime(Runtime.layer), {
  label: "mobile:cabricode",
  relayUrl: () => resolveCloudPublicConfig().relay.url ?? "",
  presence: {
    isVisible: () => AppState.currentState !== "background",
    onVisibleChange: subscribeAppState,
    draftText: (thread) =>
      appAtomRegistry.get(composerDraftsAtom)[scopedThreadKey(thread)]?.text ?? "",
    onDraftsChange: (listener) => appAtomRegistry.subscribe(composerDraftsAtom, listener),
    deviceLabel: () => (Platform.OS === "ios" ? "iOS" : "Android"),
  },
});
