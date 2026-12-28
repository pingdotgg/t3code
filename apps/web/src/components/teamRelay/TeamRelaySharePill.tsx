import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { UsersIcon } from "lucide-react";

import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { Button } from "../ui/button";
import { canShareOnTeamRelayAtom, useTeamRelayChatEnvironmentId } from "./teamRelayAvailability";
import { openTeamRelayShareDialog } from "./teamRelayShareDialogState";

/** "Share", or "Shared · N" once people have joined: opens the thread's share dialog. */
export function TeamRelaySharePill({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const canShare = useAtomValue(canShareOnTeamRelayAtom(threadRef.environmentId));
  const chatEnvironmentId = useTeamRelayChatEnvironmentId();
  const overview = useEnvironmentQuery(
    canShare && chatEnvironmentId === threadRef.environmentId
      ? teamRelayEnvironment.chatOverview({ environmentId: chatEnvironmentId, input: {} })
      : null,
  ).data;
  if (!canShare) return null;
  const channel = overview?.channels.find(
    (candidate) =>
      candidate.kind === "t3_thread" &&
      candidate.owner &&
      candidate.threadId === threadRef.threadId,
  );
  const people = channel ? channel.members.filter((key) => key !== overview!.me).length : 0;
  const label = people > 0 ? gt`Shared · ${{ count: people }}` : gt`Share`;
  return (
    <Button
      size="xs"
      variant="ghost-muted"
      className="shrink-0"
      aria-label={people > 0 ? gt`Shared with ${{ count: people }} people` : gt`Share this thread`}
      onClick={() => openTeamRelayShareDialog(threadRef)}
    >
      <UsersIcon aria-hidden />
      {label}
    </Button>
  );
}
