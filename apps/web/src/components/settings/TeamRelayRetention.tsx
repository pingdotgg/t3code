import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  TeamRelayChannelKind,
  TeamRelayOrgRole,
  TeamRelayRetentionPolicy,
} from "@t3tools/contracts/teamRelay";
import { T, useGT, useMessages, msg, plural, part } from "gt-react";

import { useEnvironmentQuery } from "../../state/query";
import { teamRelayEnvironment } from "../../state/teamRelay";
import { Badge } from "../ui/badge";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { channelLabel } from "./teamRelay.logic";
import { ConfirmActionButton, FailureNote, useTeamRelayAdmin } from "./teamRelayCommon";

const CHANNEL_KIND_LABELS = {
  public: msg("Public channels"),
  private: msg("Private channels"),
  dm: msg("Direct messages"),
  t3_thread: msg("Shared threads"),
} as const satisfies Record<TeamRelayChannelKind, unknown>;

/**
 * The org keeps every message. Retention only says so, and lists any policy the relay still holds
 * that deletes, with a confirmed way back to Keep forever for Super Admins; there's no way to set one.
 */
export function TeamRelayRetentionSection({
  environmentId,
  retention,
  myRole,
}: {
  readonly environmentId: EnvironmentId;
  readonly retention: ReadonlyArray<TeamRelayRetentionPolicy>;
  readonly myRole: TeamRelayOrgRole;
}) {
  const gt = useGT();
  const messages = useMessages();
  const admin = useTeamRelayAdmin(environmentId);
  const deleting = retention.filter((policy) => policy.keepDays !== null);
  const status = useEnvironmentQuery(
    deleting.some((policy) => policy.scope === "channel")
      ? teamRelayEnvironment.status({ environmentId, input: {} })
      : null,
  );
  // Channel names come from the compliance directory; each read is audited, so only when needed.
  const directory = useEnvironmentQuery(
    status.data?.complianceSession
      ? teamRelayEnvironment.complianceDirectory({ environmentId, input: {} })
      : null,
  );
  const channels = directory.data?.channels ?? null;
  const policyTarget = (policy: TeamRelayRetentionPolicy) =>
    policy.scope === "org"
      ? gt`Whole org`
      : policy.scope === "channel_kind" && policy.target in CHANNEL_KIND_LABELS
        ? messages(CHANNEL_KIND_LABELS[policy.target as TeamRelayChannelKind])
        : channelLabel(channels, policy.target, gt`Channel ${{ id: policy.target }}`);
  return (
    <SettingsSection id="team-relay-retention" title={gt`Retention`}>
      <SettingsRow
        title={gt`Keep forever`}
        status={<Badge variant="success">{gt`Keep forever`}</Badge>}
        description={
          deleting.length === 0
            ? gt`Your org keeps every message. Retention never deletes them.`
            : gt`Your org keeps every message. The relay still holds an older policy that deletes, listed below.`
        }
      />
      {deleting.map((policy) => {
        const keepDays = policy.keepDays ?? 0;
        const target = policyTarget(policy);
        return (
          <SettingsRow
            key={`${policy.scope}:${policy.target}`}
            title={target}
            status={<Badge variant="warning">{gt`Deletes messages`}</Badge>}
            description={gt`Deletes messages after ${plural({ count: keepDays }, { one: part`${{ count: keepDays }} day`, other: part`${{ count: keepDays }} days` })}, unless a legal hold covers them.`}
            control={
              myRole === "super_admin" ? (
                <ConfirmActionButton
                  label={<T>Keep forever</T>}
                  title={gt`Keep ${{ target }} forever?`}
                  description={gt`This policy stops deleting messages, and they're kept forever from now on. Messages it already deleted can't be brought back.`}
                  confirmVariant="default"
                  disabled={admin.disabled}
                  onConfirm={() =>
                    void admin.act({
                      _tag: "setRetention",
                      scope: policy.scope,
                      target: policy.target,
                      keepDays: null,
                    })
                  }
                />
              ) : null
            }
          />
        );
      })}
      {deleting.length > 0 && myRole !== "super_admin" ? (
        <p className="px-4 py-2 text-muted-foreground text-xs">
          <T>A Super Admin can set these back to Keep forever.</T>
        </p>
      ) : null}
      <FailureNote failure={admin.failure} />
    </SettingsSection>
  );
}
