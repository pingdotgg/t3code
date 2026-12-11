import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { environmentThreadShells } from "~/state/threads";
import { GuestShareStatus, StopSharingButton } from "../chat/GuestShareControls";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** The environment's threads with a guest link that still works, each with the way to end it. */
export function SharedThreadsSettings({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const sharedThreads = useAtomValue(
    environmentThreadShells.guestSharedThreadShellsAtom(environmentId),
  );
  return (
    <SettingsSection {...searchableSetting("shared-threads")}>
      {sharedThreads.length === 0 ? (
        <SettingsRow
          title={gt`No shared threads`}
          description={gt`Threads you share with a guest appear here.`}
        />
      ) : (
        sharedThreads.map((thread) =>
          thread.guestLink == null ? null : (
            <SettingsRow
              key={thread.id}
              title={
                <Link
                  to="/$environmentId/$threadId"
                  params={{ environmentId, threadId: thread.id }}
                  className="underline-offset-2 hover:underline"
                >
                  {thread.title}
                </Link>
              }
              description={
                <GuestShareStatus environmentId={environmentId} share={thread.guestLink} />
              }
              control={
                <StopSharingButton
                  threadRef={scopeThreadRef(environmentId, thread.id)}
                  size="sm"
                  variant="destructive-outline"
                />
              }
            />
          ),
        )
      )}
    </SettingsSection>
  );
}
