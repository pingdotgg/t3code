import type {
  ProjectId,
  ProjectRuntimeId,
  ProjectRuntimePanel,
  RuntimePanelSubscriptionInput,
  ThreadId,
} from "@t3tools/contracts";
import { use, useSyncExternalStore } from "react";

import { getDocumentActivity, subscribeDocumentActivity } from "../../lib/documentActivity";
import { HiddenThreadContext } from "../chat/backgroundThread";
import { panelUsesThreadId } from "./runtimePanel.logic";

const readDocumentVisible = () => getDocumentActivity().visible;
const readServerDocumentVisible = () => true;

/** The server runs a panel's command only while someone listens, so listen only when it shows. */
export function useRuntimePanelOnScreen(visible: boolean): boolean {
  const hiddenThread = use(HiddenThreadContext);
  const documentVisible = useSyncExternalStore(
    subscribeDocumentActivity,
    readDocumentVisible,
    readServerDocumentVisible,
  );
  return visible && !hiddenThread && documentVisible;
}

export function runtimePanelSubscriptionInput(input: {
  readonly projectId: ProjectId;
  readonly runtimeId: ProjectRuntimeId;
  readonly threadId: ThreadId;
  readonly panel: ProjectRuntimePanel;
}): RuntimePanelSubscriptionInput {
  return {
    projectId: input.projectId,
    runtimeId: input.runtimeId,
    panelId: input.panel.id,
    ...(panelUsesThreadId(input.panel) ? { threadId: input.threadId } : {}),
  };
}
