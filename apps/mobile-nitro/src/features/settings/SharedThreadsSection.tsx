import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { formatQueryError } from "../../state/forge.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useStopGuestSharing } from "../thread/ThreadGuestShareBar.tsx";

/** apps/mobile's SharedThreadsSection: the threads with a guest link that still works. */
export function SharedThreadsSection(props: { readonly environmentId: EnvironmentId }) {
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(props.environmentId),
    (config) => config?.environment.capabilities.guestShareList === true,
  );
  return supported ? <SharedThreads environmentId={props.environmentId} /> : null;
}

function SharedThreads({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const sharesAtom = serverEnvironment.guestShares({ environmentId, input: {} });
  const result = useAtomValue(sharesAtom);
  const error = result._tag === "Failure" ? formatQueryError(result.cause, m) : null;
  const shares = result._tag === "Success" ? result.value.shares : [];
  const { stopSharing, busy } = useStopGuestSharing(useAtomRefresh(sharesAtom));
  if (error === null && shares.length === 0) return null;
  return (
    <GroupedSection title={m(msg("Shared threads"))}>
      {error === null ? null : <GroupedRow title={error} />}
      {shares.map(({ threadId, shareId, title, guestName }) => (
        <GroupedRow
          key={threadId}
          title={title}
          subtitle={
            guestName === null ? m(msg("Guest link active")) : m(msg`${{ guestName }} is a guest`)
          }
          accessory={
            <Button
              label={m(msg("Stop sharing"))}
              tone="text"
              compact
              disabled={busy || !canOperate}
              onPress={() => void stopSharing({ environmentId, threadId }, shareId)}
            />
          }
        />
      ))}
    </GroupedSection>
  );
}
