import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type { ScopedThreadRef, SwarmPeer } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import type { ComponentProps } from "react";

import { useSideThreadTrigger } from "~/hooks/useSideThreadTrigger";
import { openSideThread } from "~/lib/sideChatPane";
import { cn } from "~/lib/utils";
import { useLinkedThreadOpener } from "~/state/linkedThreadView";
import { buildThreadRouteParams } from "~/threadRoutes";

/**
 * Whatever stands for an agent, as the button that opens its chat: a tab beside the swarm in
 * `panelRef`'s panel, unless the click or the setting asks for the main view.
 */
export function SwarmAgentTrigger({
  panelRef,
  peer,
  className,
  ...props
}: ComponentProps<"button"> & {
  panelRef: ScopedThreadRef;
  peer: Pick<SwarmPeer, "name" | "environmentId" | "threadId">;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const trigger = useSideThreadTrigger();
  const { name, environmentId, threadId } = peer;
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
      {...trigger(open)}
      className={cn(
        "cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        className,
      )}
    />
  );
}
