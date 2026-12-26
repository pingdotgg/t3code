import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useStopGuestSharing } from "../thread/ThreadGuestShareBar.tsx";

/** apps/mobile's SharedThreadsSection: the threads with a guest link that still works. */
export function SharedThreadsSection(props: { readonly environmentId: EnvironmentId }) {
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  return config?.environment.capabilities.guestShareList === true ? (
    <SharedThreads environmentId={props.environmentId} />
  ) : null;
}

function SharedThreads({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const sharesAtom = serverEnvironment.guestShares({ environmentId, input: {} });
  const data = useAtomValue(
    sharesAtom,
    AsyncResult.getOrElse(() => null),
  );
  const { stopSharing, busy } = useStopGuestSharing(useAtomRefresh(sharesAtom));
  if (data === null || data.shares.length === 0) return null;
  return (
    <GroupedSection title={m(msg("Shared threads"))}>
      {data.shares.map(({ threadId, title, guestName }) => (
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
              onPress={() => void stopSharing({ environmentId, threadId })}
            />
          }
        />
      ))}
    </GroupedSection>
  );
}
