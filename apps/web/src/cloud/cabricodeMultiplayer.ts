import { createMultiplayerAtoms } from "@t3tools/client-runtime/state/cabricodeMultiplayer";

import { readComposerDraftPrompt, useComposerDraftStore } from "../composerDraftStore";
import { isElectron } from "../env";
import { isPageInView, subscribePageInView } from "../lib/documentActivity";
import { cloudHttpAtomRuntime, cloudRelayUrl } from "./cabricodeAccount";
import { hasCloudPublicConfig } from "./publicConfig";

export const {
  participantsAtom: threadParticipantsAtom,
  recipientsAtom: handoffRecipientsAtom,
  handoffsAtom,
  newHandoffCountAtom,
  send: sendHandoff,
  setStatus: setHandoffStatus,
  remove: deleteHandoff,
} = createMultiplayerAtoms(cloudHttpAtomRuntime, {
  label: "cabricode",
  relayUrl: () => (hasCloudPublicConfig() ? cloudRelayUrl() : ""),
  presence: {
    isVisible: () => isPageInView(window),
    onVisibleChange: (listener) => subscribePageInView(listener, window),
    draftText: (thread) => readComposerDraftPrompt(thread) ?? "",
    onDraftsChange: (listener) => useComposerDraftStore.subscribe(listener),
    deviceLabel: () => (isElectron ? "Desktop" : "Web"),
  },
});
