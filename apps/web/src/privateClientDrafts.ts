import { msg } from "gt-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { createEnvironmentRpcCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { connectionAtomRuntime } from "./connection/runtime";
import { environmentSummaries } from "./state/presentation";
import { createPrivateDraftStorage } from "./privateClientDraftStorage";
import { getPrivateClientStatus, setPrivateClientStatus } from "./privateClientState";

const getDrafts = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: msg("Read server drafts"),
  tag: WS_METHODS.serverGetComposerDrafts,
});
const saveDrafts = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: msg("Save server drafts"),
  tag: WS_METHODS.serverSaveComposerDrafts,
});
const connectedIds = () => appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom);

async function waitForConnection(): Promise<readonly EnvironmentId[]> {
  const current = connectedIds();
  if (current.length > 0) return current;
  return new Promise((resolve) => {
    const unsubscribe = appAtomRegistry.subscribe(
      environmentSummaries.connectedEnvironmentIdsAtom,
      (ids) => {
        if (ids.length === 0) return;
        unsubscribe();
        resolve(ids);
      },
    );
  });
}

const storage = createPrivateDraftStorage({
  environments: async () =>
    getPrivateClientStatus().hydrated ? connectedIds() : waitForConnection(),
  read: async (id) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      getDrafts,
      { environmentId: EnvironmentId.make(id), input: {} },
      { reportFailure: false },
    );
    if (result._tag !== "Success")
      throw new Error(
        "Could not load server drafts. Connect to a server that supports server drafts, then retry.",
      );
    return result.value;
  },
  save: async (id, input) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      saveDrafts,
      { environmentId: EnvironmentId.make(id), input },
      { reportFailure: false },
    );
    if (result._tag !== "Success")
      throw new Error(
        "Drafts were not saved. Keep this window open. Check the server connection or another client editing drafts.",
      );
    return result.value;
  },
});

export async function readPrivateClientDrafts(): Promise<string | null> {
  setPrivateClientStatus({ phase: "loading", message: msg("Loading drafts from the server.") });
  const content = await storage.read();
  setPrivateClientStatus({ unavailableServers: storage.unavailableCount() });
  return content;
}

export async function savePrivateClientDrafts(content: string): Promise<void> {
  await storage.save(content);
}
