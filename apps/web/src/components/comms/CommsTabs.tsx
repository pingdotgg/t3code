import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayIdentity, TeamRelayStatus } from "@t3tools/contracts/teamRelay";
import { T, useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { useEnvironmentSettings } from "~/hooks/useSettings";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { TeamRelayComplianceSections } from "../settings/TeamRelayCompliance";
import { TeamRelayRetentionSection } from "../settings/TeamRelayRetention";
import {
  TeamRelayOrgAdminSections,
  TeamRelayPeopleAdminSections,
} from "../settings/TeamRelayOrgAdmin";
import { InviteSection, PeopleSection } from "../settings/TeamRelayPeople";
import { TeamRelayChat } from "../teamRelay/TeamRelayChatPage";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { CommsBots } from "./CommsBots";
import { isRelayAdminRole } from "./comms.logic";
import { CommsTabPage, useComms } from "./CommsPage";

export function CommsChatTab() {
  const { environmentId } = useComms();
  return <TeamRelayChat key={environmentId} environmentId={environmentId} />;
}

export function CommsBotsTab() {
  return (
    <CommsTabPage tab="bots">
      {({ environmentId, status }) => <CommsBots environmentId={environmentId} status={status} />}
    </CommsTabPage>
  );
}

type TabProps = { readonly environmentId: EnvironmentId; readonly status: TeamRelayStatus | null };

export function CommsPeopleTab() {
  return <CommsTabPage tab="people">{(context) => <CommsPeople {...context} />}</CommsTabPage>;
}

/** Admins manage people, invite requests and groups; a Member who may invite gets the form. */
export function CommsPeople({ environmentId, status }: TabProps) {
  const identity = status?.identity;
  if (!identity) return null;
  if (!isRelayAdminRole(identity.orgRole)) {
    const invites = status.permissions?.invites ?? "none";
    return invites === "none" ? null : (
      <InviteSection environmentId={environmentId} mode={invites} />
    );
  }
  return <AdminPeople environmentId={environmentId} identity={identity} />;
}

type Identity = TeamRelayIdentity;

function AdminPeople({
  environmentId,
  identity,
}: {
  readonly environmentId: EnvironmentId;
  readonly identity: Identity;
}) {
  const messages = useMessages();
  const people = useEnvironmentQuery(
    teamRelayEnvironment.people({ environmentId, input: {} }),
    messages,
  );
  const org = useEnvironmentQuery(teamRelayEnvironment.org({ environmentId, input: {} }), messages);
  return (
    <>
      <PeopleSection
        environmentId={environmentId}
        people={people}
        myRole={identity.orgRole}
        myPersonId={identity.personId}
      />
      <OrgLoaded org={org}>
        {(data) => (
          <TeamRelayPeopleAdminSections
            environmentId={environmentId}
            org={data}
            people={people.data}
            myRole={identity.orgRole}
          />
        )}
      </OrgLoaded>
    </>
  );
}

export function CommsOrgTab() {
  return <CommsTabPage tab="org">{(context) => <CommsOrg {...context} />}</CommsTabPage>;
}

export function CommsOrg({ environmentId, status }: TabProps) {
  return status?.identity ? (
    <AdminOrg environmentId={environmentId} identity={status.identity} />
  ) : null;
}

function AdminOrg({
  environmentId,
  identity,
}: {
  readonly environmentId: EnvironmentId;
  readonly identity: Identity;
}) {
  const messages = useMessages();
  const people = useEnvironmentQuery(
    teamRelayEnvironment.people({ environmentId, input: {} }),
    messages,
  );
  const org = useEnvironmentQuery(teamRelayEnvironment.org({ environmentId, input: {} }), messages);
  return (
    <OrgLoaded org={org}>
      {(data) => (
        <>
          <TeamRelayOrgAdminSections
            environmentId={environmentId}
            org={data}
            people={people.data}
            myRole={identity.orgRole}
          />
          <TeamRelayRetentionSection
            environmentId={environmentId}
            retention={data.retention}
            myRole={identity.orgRole}
          />
        </>
      )}
    </OrgLoaded>
  );
}

export function CommsComplianceTab() {
  return (
    <CommsTabPage tab="compliance">{(context) => <CommsCompliance {...context} />}</CommsTabPage>
  );
}

export function CommsCompliance({ environmentId, status }: TabProps) {
  return status?.identity ? <Compliance environmentId={environmentId} status={status} /> : null;
}

function Compliance({
  environmentId,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: TeamRelayStatus;
}) {
  const messages = useMessages();
  const settings = useEnvironmentSettings(environmentId);
  const admin = status.identity !== null && isRelayAdminRole(status.identity.orgRole);
  // Only Admins may list people; an officer who isn't one picks from the compliance directory.
  const people = useEnvironmentQuery(
    admin ? teamRelayEnvironment.people({ environmentId, input: {} }) : null,
    messages,
  );
  return (
    <TeamRelayComplianceSections
      environmentId={environmentId}
      status={status}
      googleClientId={settings.teamRelayGoogleClientId}
      people={people.data}
    />
  );
}

function OrgLoaded<A>({
  org,
  children,
}: {
  readonly org: {
    readonly data: A | null;
    readonly isPending: boolean;
    readonly error: string | null;
    readonly refresh: () => void;
  };
  readonly children: (data: A) => ReactNode;
}) {
  const gt = useGT();
  if (org.data !== null) return children(org.data);
  if (org.isPending) return <Skeleton className="h-8 w-full" />;
  return (
    <SettingsSection id="team-relay-org-settings" title={gt`Org settings`}>
      <SettingsRow
        title={gt`Could not load org admin`}
        description={org.error}
        control={
          <Button size="xs" variant="outline" onClick={org.refresh}>
            <T>Retry</T>
          </Button>
        }
      />
    </SettingsSection>
  );
}
