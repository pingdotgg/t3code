import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { KIN_APP_COPY } from "@t3tools/client-runtime/kin/kinAppCopy";
import { kinHostWhen } from "@t3tools/client-runtime/kin/kinHostCare";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import { kinClient } from "../kinClient";
import {
  KinSettingsEmpty,
  KinSettingsEnd,
  KinSettingsLoadFailed,
  KinSettingsLoading,
  KinSettingsRow,
  KinSettingsSection,
  KinSettingsStatus,
} from "./KinSettingsLayout";

const COPY = KIN_APP_COPY.phoneApps;

/**
 * Settings › Kin's computer › Phone apps: the minimum, its links, and each phone seen in 30 days,
 * so the owner can tell whether raising the minimum would stop someone. Owners and co-owners.
 */
export function KinPhoneAppsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly now: number;
}) {
  const atom = kinClient.appBuilds({ environmentId: props.environmentId, input: {} });
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const builds = Option.getOrNull(AsyncResult.value(result));
  const when = kinHostWhen(props.now);
  return (
    <div className="flex flex-col gap-2">
      <KinSettingsSection title={COPY.title}>
        {builds === null ? (
          AsyncResult.isFailure(result) ? (
            <KinSettingsLoadFailed onRetry={refresh}>{COPY.unreadable}</KinSettingsLoadFailed>
          ) : (
            <KinSettingsLoading rows={2} />
          )
        ) : (
          <>
            <KinSettingsRow
              title={
                builds.minimumLevel === null ? COPY.anyVersion : COPY.minimum(builds.minimumLevel)
              }
              detail={`${COPY.iosLink(builds.links.ios)} · ${COPY.androidLink(builds.links.android)}`}
              wrap
            />
            {builds.phones.length === 0 ? (
              <KinSettingsEmpty>{COPY.none}</KinSettingsEmpty>
            ) : (
              builds.phones.map((phone) => (
                <KinSettingsRow
                  // No session id leaves the host; one person's two phones differ in these.
                  key={`${phone.person ?? ""}:${phone.os ?? ""}:${phone.version}:${phone.lastSeenAt}`}
                  title={phone.person ?? COPY.unknownPerson}
                  detail={[
                    COPY.os(phone.os),
                    COPY.build(phone.version, phone.level),
                    when(phone.lastSeenAt),
                  ]
                    .filter((part) => part !== null)
                    .join(" · ")}
                  status={
                    phone.below ? (
                      <KinSettingsStatus tone="error">{COPY.below}</KinSettingsStatus>
                    ) : null
                  }
                />
              ))
            )}
          </>
        )}
      </KinSettingsSection>
      <KinSettingsEnd>{COPY.footer}</KinSettingsEnd>
    </div>
  );
}
