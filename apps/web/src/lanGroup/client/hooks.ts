import type {
  LanGroupCommand,
  LanGroupCommandResult,
  LanGroupId,
  LanGroupListResult,
  LanGroupPersonalAiState,
} from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { createBrowserLanGroupClient } from "../shell/browserClient";
import { createRpcLanGroupClient } from "../shell/rpcClient";
import { isLanGroupBrowserPage } from "../browserPage";
import { createFakeLanGroupClient, isLanGroupFakeEnabled } from "./fakeClient";
import type { LanGroupClient } from "./LanGroupClient";
import { applyLanGroupStreamItem, EMPTY_LAN_GROUP_VIEW, type LanGroupViewState } from "./reduce";

/**
 * The one client the page uses, picked once: the fake when asked for, the browser client on the
 * group port's pages, else the desktop RPC client. Owned by the contract.
 */
let sharedClient: LanGroupClient | null = null;

export function getLanGroupClient(): LanGroupClient {
  if (sharedClient !== null) return sharedClient;
  sharedClient = isLanGroupFakeEnabled()
    ? createFakeLanGroupClient()
    : isLanGroupBrowserPage()
      ? createBrowserLanGroupClient()
      : createRpcLanGroupClient();
  return sharedClient;
}

/** Tests and stories swap the client. */
export function setLanGroupClientForTesting(client: LanGroupClient | null): void {
  sharedClient = client;
}

const EMPTY_LIST: LanGroupListResult = { groups: [], pendingAiRequests: 0 };

export function useLanGroupList(): LanGroupListResult {
  const [value, setValue] = useState(EMPTY_LIST);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the client's group-list subscription open while mounted
  useEffect(() => getLanGroupClient().subscribeList(setValue), []);
  return value;
}

/** Key the component on `groupId`, so a new group starts from an empty view. */
export function useLanGroupView(groupId: LanGroupId): LanGroupViewState {
  const [view, setView] = useState(EMPTY_LAN_GROUP_VIEW);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the group's event subscription open while mounted
  useEffect(
    () =>
      getLanGroupClient().subscribeGroup(groupId, (item) =>
        setView((current) => applyLanGroupStreamItem(current, item)),
      ),
    [groupId],
  );
  return view;
}

export function sendLanGroupCommand(
  groupId: LanGroupId,
  command: LanGroupCommand,
  requestId?: string,
): Promise<LanGroupCommandResult> {
  return getLanGroupClient().command(groupId, command, requestId);
}

export function usePersonalAiState(): LanGroupPersonalAiState | null {
  const [state, setState] = useState<LanGroupPersonalAiState | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the personal AI subscription open while mounted
  useEffect(() => getLanGroupClient().subscribePersonalAi(setState), []);
  return state;
}
