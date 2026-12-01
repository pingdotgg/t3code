import { createKinWaiting } from "@t3tools/client-runtime/kin/kinWaitingStore";

import { writeFileAtomically } from "../../../lib/atomic-file";
import { uuidv4 } from "../../../lib/uuid";
import { appAtomRegistry } from "../../../state/atom-registry";

const WAITING_FILE = "kin-waiting.json";

async function waitingFile() {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, WAITING_FILE);
}

/** Messages waiting for an agent's reply, in this phone's app files only. */
export const kinWaiting = createKinWaiting({
  registry: appAtomRegistry,
  storage: {
    load: async () => {
      const file = await waitingFile();
      return file.exists ? await file.text() : null;
    },
    save: async (payload) => writeFileAtomically(await waitingFile(), payload),
  },
  // A relaunch is a new session: what waited reads as held.
  session: uuidv4(),
  makeId: uuidv4,
});
