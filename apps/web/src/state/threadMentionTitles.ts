import { createThreadMentionTitles } from "@t3tools/client-runtime/state/peerLinks";

import { environmentPresentations } from "./presentation";
import { orchestrationEnvironment } from "./orchestration";
import { peerLinkEnvironment } from "./peerLinks";
import { environmentThreadShells } from "./threads";

export const threadMentionTitles = createThreadMentionTitles({
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  shells: environmentThreadShells,
  peers: peerLinkEnvironment,
  orchestration: orchestrationEnvironment,
});
