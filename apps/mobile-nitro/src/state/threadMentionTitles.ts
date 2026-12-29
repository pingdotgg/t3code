import { createThreadMentionTitles } from "@t3tools/client-runtime/state/peerLinks";

import { environmentPresentations } from "./environments.ts";
import { orchestrationEnvironment } from "./orchestration.ts";
import { peerLinkEnvironment } from "./peerLinks.ts";
import { environmentThreadShells } from "./threads.ts";

export const threadMentionTitles = createThreadMentionTitles({
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  shells: environmentThreadShells,
  peers: peerLinkEnvironment,
  orchestration: orchestrationEnvironment,
});
