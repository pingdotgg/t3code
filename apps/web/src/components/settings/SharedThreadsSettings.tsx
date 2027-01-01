import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { guestLinkEnd, guestLinkStatus } from "@t3tools/client-runtime/shared-threads";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { useMessages } from "gt-react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { textDirection } from "~/textDirection";
import { StopSharingButton } from "../chat/GuestShareControls";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** The environment's threads with a guest link that still works, each with the way to end it. */
export function SharedThreadsSettings({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const m = useMessages();
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const searchableSetting = useSearchableSetting();
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.guestShareList === true,
  );
  const { data, error, refresh } = useEnvironmentQuery(
    supported ? serverEnvironment.guestShares({ environmentId, input: {} }) : null,
  );
  if (error === null && !data?.shares.length) return null;
  return (
    <SettingsSection {...searchableSetting("shared-threads")}>
      {error === null ? null : (
        <SettingsRow title={<span className="text-destructive">{error}</span>} />
      )}
      {(error === null ? data?.shares : null)?.map(
        ({ threadId, shareId, title, guestName, expiresAt }) => (
          <SettingsRow
            key={threadId}
            title={
              <Link
                to="/$environmentId/$threadId"
                params={{ environmentId, threadId }}
                dir={textDirection(title)}
                className="underline-offset-2 hover:underline"
              >
                {title}
              </Link>
            }
            description={[
              guestLinkStatus(guestName, m),
              guestLinkEnd(environmentId, expiresAt ?? undefined, nowMs, m),
            ]
              .filter((part) => part !== null)
              .join(" · ")}
            control={
              <StopSharingButton
                threadRef={scopeThreadRef(environmentId, threadId)}
                shareId={shareId}
                onStopped={refresh}
              />
            }
          />
        ),
      )}
    </SettingsSection>
  );
}
