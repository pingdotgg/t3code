import type { SwarmPeer } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CirclePauseIcon, CircleStopIcon, CircleAlertIcon, ActivityIcon } from "lucide-react";

import { cn } from "~/lib/utils";

export function SwarmPeerState({ peer }: { peer: SwarmPeer }) {
  const gt = useGT();
  const states = {
    working: [ActivityIcon, gt`Working`, "text-success-foreground"],
    waiting: [CirclePauseIcon, gt`Waiting`, "text-info-foreground"],
    error: [CircleAlertIcon, gt`Error`, "text-destructive-foreground"],
    killed: [CircleStopIcon, gt`Killed`, "text-secondary-label"],
  } as const satisfies Record<SwarmPeer["state"], readonly [typeof ActivityIcon, string, string]>;
  const [StateIcon, text, color] = states[peer.state];
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-1.5", color)}>
      <StateIcon aria-hidden className="size-3.5" />
      {text}
    </span>
  );
}
