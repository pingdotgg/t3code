import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type { ScopedThreadRef, SwarmPeer } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import type { ComponentProps } from "react";

import { useRightPanelSheetLayout } from "~/hooks/useRightPanelSheetLayout";
import { useSideThreadTrigger } from "~/hooks/useSideThreadTrigger";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { openSideThread } from "~/lib/sideChatPane";
import { cn } from "~/lib/utils";
import { requestWorkspaceContentFocus } from "~/lib/workspaceFocus";
import { useRightPanelStore } from "~/rightPanelStore";
import { useLinkedThreadOpener } from "~/state/linkedThreadView";
import { buildThreadRouteParams } from "~/threadRoutes";

/**
 * Whatever stands for an agent, as the button that opens its chat: a tab beside the swarm in
 * `panelRef`'s panel, unless the click or the setting asks for the main view. The coordinator's chat
 * is the one the panel belongs to, so that one comes out from under the panel and takes the focus.
 */
export function SwarmAgentTrigger({
  panelRef,
  peer,
  inline = false,
  className,
  ...props
}: ComponentProps<"button"> & {
  panelRef: ScopedThreadRef;
  /** Reads as a link in a line of text. */
  inline?: boolean;
  peer: Pick<SwarmPeer, "name" | "environmentId" | "threadId">;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const trigger = useSideThreadTrigger();
  const view = useOwnerWindow();
  const sheet = useRightPanelSheetLayout();
  const { name, environmentId, threadId } = peer;
  const isOwnChat = environmentId === panelRef.environmentId && threadId === panelRef.threadId;
  const linked = useLinkedThreadOpener(
    panelRef,
    environmentId === panelRef.environmentId ? undefined : { environmentId, threadId, label: name },
    name,
  );
  const open = (intent: SideThreadOpenIntent) => {
    if (linked !== null) {
      linked.open(intent);
      return;
    }
    if (isOwnChat) {
      const panel = useRightPanelStore.getState();
      panel.setMaximized(panelRef, false);
      if (sheet) panel.close(panelRef);
      requestWorkspaceContentFocus(view.document);
    }
    openSideThread({
      threadRef: { environmentId, threadId },
      panelRef,
      intent,
      navigate: (threadRef) =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        }),
    });
  };
  return (
    <button
      type="button"
      aria-label={gt`Open ${{ name }}'s chat`}
      {...props}
      {...trigger(open, { panel: !isOwnChat })}
      className={cn(
        "cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        inline && "rounded-sm text-start select-text hover:underline",
        className,
      )}
    />
  );
}
