import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { StopSharingButton } from "../chat/GuestShareControls";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** The environment's threads with a guest link that still works, each with the way to end it. */
export function SharedThreadsSettings({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.guestShareList === true,
  );
  const { data, refresh } = useEnvironmentQuery(
    supported ? serverEnvironment.guestShares({ environmentId, input: {} }) : null,
  );
  if (data === null) return null;
  return (
    <SettingsSection {...searchableSetting("shared-threads")}>
      {data.shares.length === 0 ? <SettingsRow title={gt`No shared threads`} /> : null}
      {data.shares.map(({ threadId, title, guestName }) => (
        <SettingsRow
          key={threadId}
          title={
            <Link
              to="/$environmentId/$threadId"
              params={{ environmentId, threadId }}
              className="underline-offset-2 hover:underline"
            >
              {title}
            </Link>
          }
          description={guestName === null ? gt`Guest link active` : gt`${{ guestName }} is a guest`}
          control={
            <StopSharingButton
              threadRef={scopeThreadRef(environmentId, threadId)}
              onStopped={refresh}
            />
          }
        />
      ))}
    </SettingsSection>
  );
}
