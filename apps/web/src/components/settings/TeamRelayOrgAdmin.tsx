import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  TeamRelayGrantSubjectType,
  TeamRelayOrg,
  TeamRelayOrgRole,
  TeamRelayOrgSettings,
  TeamRelayOrgSettingsPatch,
  TeamRelayPerson,
  TeamRelayThreadShareLevel,
} from "@t3tools/contracts/teamRelay";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { PingEmojiAdmin } from "../teamRelay/ping/PingEmojiAdmin";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { isRelayGuest, personName } from "./teamRelay.logic";
import {
  ConfirmActionButton,
  FailureNote,
  PeopleChips,
  PersonPicker,
  ROLE_LABELS,
  ROLES,
  SHARE_LEVEL_LABELS,
  SHARE_LEVELS,
  useTeamRelayAdmin,
} from "./teamRelayCommon";

type OrgAdminProps = {
  readonly environmentId: EnvironmentId;
  readonly org: TeamRelayOrg;
  readonly people: ReadonlyArray<TeamRelayPerson> | null;
  readonly myRole: TeamRelayOrgRole;
};

/** Messaging → People, after the people list: invite requests and user groups. */
export function TeamRelayPeopleAdminSections({ environmentId, org, people }: OrgAdminProps) {
  return (
    <>
      <InviteRequestsSection org={org} people={people} environmentId={environmentId} />
      <GroupsSection org={org} people={people} environmentId={environmentId} />
    </>
  );
}

/**
 * Messaging → Org admin for relay Admins and Super Admins: org settings, confidential-mode grants,
 * full-access shares and, for Super Admins, Compliance Officers. The relay decides each change;
 * controls a role can't use are disabled, not hidden, so the policy stays visible.
 */
export function TeamRelayOrgAdminSections({ environmentId, org, people, myRole }: OrgAdminProps) {
  return (
    <>
      <OrgSettingsSection settings={org.settings} myRole={myRole} environmentId={environmentId} />
      <PingEmojiAdmin environmentId={environmentId} />
      <ConfidentialSection org={org} people={people} environmentId={environmentId} />
      <FullAccessSharesSection org={org} people={people} />
      {myRole === "super_admin" ? (
        <ComplianceOfficersSection org={org} people={people} environmentId={environmentId} />
      ) : null}
    </>
  );
}

function OrgSettingsSection({
  settings,
  myRole,
  environmentId,
}: {
  readonly settings: TeamRelayOrgSettings;
  readonly myRole: TeamRelayOrgRole;
  readonly environmentId: EnvironmentId;
}) {
  const admin = useTeamRelayAdmin(environmentId);
  const gt = useGT();
  const messages = useMessages();
  const canChange = myRole === "super_admin";
  const disabled = admin.disabled || !canChange;
  const set = (patch: TeamRelayOrgSettingsPatch) =>
    void admin.act({ _tag: "setOrgSettings", patch });
  const toggles = [
    {
      key: "membersCanCreateChannels",
      title: gt`Members can create channels`,
      description: null,
    },
    {
      key: "membersCanInvite",
      title: gt`Members can invite people`,
      description: gt`When off, a Member's invite waits for an Admin to approve it.`,
    },
    {
      key: "guestsEnabled",
      title: gt`Guests`,
      description: gt`Allow people from outside the org.`,
    },
    {
      key: "confidentialModeEnabled",
      title: gt`Confidential mode`,
      description: gt`Lets people with a grant start end-to-end encrypted DMs. The org can't read those messages.`,
    },
  ] as const;
  return (
    <SettingsSection
      id="team-relay-org-settings"
      title={gt`Org settings`}
      headerAction={
        canChange ? null : (
          <span className="text-muted-foreground text-xs">
            <T>Only Super Admins can change these.</T>
          </span>
        )
      }
    >
      {toggles.map((toggle) => (
        <SettingsRow
          key={toggle.key}
          title={toggle.title}
          description={toggle.description}
          control={
            <Switch
              checked={settings[toggle.key]}
              disabled={disabled}
              aria-label={toggle.title}
              onCheckedChange={(checked) => set({ [toggle.key]: Boolean(checked) })}
            />
          }
        />
      ))}
      <SettingsRow
        title={gt`Thread sharing limit`}
        description={gt`The most access someone with each role can be given to a shared thread.`}
      >
        <div className="grid gap-2 px-4 pb-3 sm:grid-cols-2">
          {ROLES.map((role) => (
            <label key={role} className="flex items-center justify-between gap-2 text-sm">
              {messages(ROLE_LABELS[role])}
              <Select
                value={settings.threadShareCaps[role]}
                disabled={disabled}
                onValueChange={(value) => {
                  if (value && value !== settings.threadShareCaps[role])
                    set({ threadShareCaps: { [role]: value as TeamRelayThreadShareLevel } });
                }}
              >
                <SelectTrigger
                  size="sm"
                  aria-label={gt`Thread sharing limit for ${{ role: messages(ROLE_LABELS[role]) }}`}
                >
                  <SelectValue>
                    {messages(SHARE_LEVEL_LABELS[settings.threadShareCaps[role]])}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {SHARE_LEVELS.map((level) => (
                    <SelectItem key={level} value={level}>
                      {messages(SHARE_LEVEL_LABELS[level])}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </label>
          ))}
        </div>
      </SettingsRow>
      <FailureNote failure={admin.failure} />
    </SettingsSection>
  );
}

function InviteRequestsSection({
  org,
  people,
  environmentId,
}: {
  readonly org: TeamRelayOrg;
  readonly people: ReadonlyArray<TeamRelayPerson> | null;
  readonly environmentId: EnvironmentId;
}) {
  const admin = useTeamRelayAdmin(environmentId);
  const gt = useGT();
  const messages = useMessages();
  return (
    <SettingsSection id="team-relay-invite-requests" title={gt`Invite requests`}>
      {org.inviteRequests.length === 0 ? (
        <SettingsRow title={gt`No pending requests`} />
      ) : (
        org.inviteRequests.map((request) => (
          <SettingsRow
            key={request.id}
            title={request.displayName}
            description={gt`${{ email: request.email }} · ${{ role: messages(ROLE_LABELS[request.orgRole]) }} · asked by ${{ name: personName(people, request.requestedBy) }}`}
            control={
              <div className="flex items-center gap-2">
                <Button
                  size="xs"
                  disabled={admin.disabled}
                  onClick={() =>
                    void admin.act({
                      _tag: "decideInvite",
                      requestId: request.id,
                      decision: "approve",
                    })
                  }
                >
                  <T>Approve</T>
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={admin.disabled}
                  onClick={() =>
                    void admin.act({
                      _tag: "decideInvite",
                      requestId: request.id,
                      decision: "decline",
                    })
                  }
                >
                  <T>Decline</T>
                </Button>
              </div>
            }
          />
        ))
      )}
    </SettingsSection>
  );
}

function GroupsSection({
  org,
  people,
  environmentId,
}: {
  readonly org: TeamRelayOrg;
  readonly people: ReadonlyArray<TeamRelayPerson> | null;
  readonly environmentId: EnvironmentId;
}) {
  const admin = useTeamRelayAdmin(environmentId);
  const gt = useGT();
  const [name, setName] = useState("");
  const create = async () => {
    if (name.trim() === "") return;
    if (await admin.act({ _tag: "createGroup", name: name.trim() })) setName("");
  };
  const active = (people ?? []).filter((person) => person.status === "active");
  return (
    <SettingsSection id="team-relay-groups" title={gt`User groups`}>
      <SettingsRow
        title={gt`Create a group`}
        description={gt`Groups can hold a confidential-mode grant for all their members.`}
        control={
          <div className="flex w-full items-center gap-2 sm:w-auto">
            <div className="min-w-0 flex-1 sm:w-44 sm:flex-none">
              <Input
                aria-label={gt`Group name`}
                placeholder={gt`Group name`}
                maxLength={80}
                value={name}
                onChange={(event) => setName(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void create();
                }}
              />
            </div>
            <Button
              size="xs"
              disabled={admin.disabled || name.trim() === ""}
              onClick={() => void create()}
            >
              <T context="verb, creates a group">Create</T>
            </Button>
          </div>
        }
      />
      {org.groups.map((group) => (
        <SettingsRow
          key={group.id}
          title={group.name}
          description={group.memberIds.length === 0 ? gt`No members yet.` : null}
          control={
            <div className="flex items-center gap-2">
              <PersonPicker
                label={gt`Add member to ${{ group: group.name }}`}
                people={active.filter((person) => !group.memberIds.includes(person.id))}
                disabled={admin.disabled}
                onPick={(personId) =>
                  void admin.act({ _tag: "addGroupMember", groupId: group.id, personId })
                }
              />
              <ConfirmActionButton
                label={<T context="verb, archives a group">Archive</T>}
                title={gt`Archive ${{ group: group.name }}?`}
                description={gt`Its members leave the group and any confidential-mode grant it holds ends. The relay can't restore an archived group: to undo this, create a new group and add the members again.`}
                disabled={admin.disabled}
                onConfirm={() => void admin.act({ _tag: "archiveGroup", groupId: group.id })}
              />
            </div>
          }
        >
          {group.memberIds.length > 0 ? (
            <div className="px-4 pb-3">
              <PeopleChips
                ids={group.memberIds}
                people={people}
                disabled={admin.disabled}
                onRemove={(personId) =>
                  void admin.act({ _tag: "removeGroupMember", groupId: group.id, personId })
                }
              />
            </div>
          ) : null}
        </SettingsRow>
      ))}
      <FailureNote failure={admin.failure} />
    </SettingsSection>
  );
}

/** Shared threads anyone holds at Full: they can answer approvals as the owner. Read only. */
function FullAccessSharesSection({
  org,
  people,
}: {
  readonly org: TeamRelayOrg;
  readonly people: ReadonlyArray<TeamRelayPerson> | null;
}) {
  const gt = useGT();
  const groupName = (id: string) => org.groups.find((group) => group.id === id)?.name ?? id;
  return (
    <SettingsSection id="team-relay-full-access" title={gt`Full-access thread shares`}>
      {org.fullAccessShares.length === 0 ? (
        <SettingsRow title={gt`No thread is shared at Full`} />
      ) : (
        org.fullAccessShares.map((share) => {
          const subject =
            share.subjectType === "group"
              ? groupName(share.subjectId)
              : share.subjectType === "person"
                ? personName(people, share.subjectId)
                : share.subjectId;
          const owner = personName(people, share.ownerId);
          const by = personName(people, share.grantedBy);
          const at = new Date(share.grantedAt).toLocaleDateString();
          return (
            <SettingsRow
              key={`${share.thread}:${share.subjectType}:${share.subjectId}`}
              title={subject}
              description={gt`${{ owner }}'s thread · shared by ${{ by }} on ${{ at }}`}
            />
          );
        })
      )}
    </SettingsSection>
  );
}

function ConfidentialSection({
  org,
  people,
  environmentId,
}: {
  readonly org: TeamRelayOrg;
  readonly people: ReadonlyArray<TeamRelayPerson> | null;
  readonly environmentId: EnvironmentId;
}) {
  const admin = useTeamRelayAdmin(environmentId);
  const gt = useGT();
  const groupName = (id: string) => org.groups.find((group) => group.id === id)?.name ?? id;
  const granted = new Set(org.grants.confidential.map((g) => `${g.subjectType}:${g.subjectId}`));
  const subjects = [
    ...org.groups.map((group) => ({ key: `group:${group.id}`, label: group.name })),
    ...(people ?? [])
      .filter((person) => person.status === "active")
      .map((person) => ({ key: `person:${person.id}`, label: person.displayName })),
  ].filter((subject) => !granted.has(subject.key));
  const grant = (key: string) => {
    const [subjectType, subjectId] = key.split(":") as [TeamRelayGrantSubjectType, string];
    void admin.act({ _tag: "grantConfidential", subjectType, subjectId });
  };
  return (
    <SettingsSection id="team-relay-confidential" title={gt`Confidential mode`}>
      <SettingsRow
        title={gt`Grant confidential mode`}
        description={
          org.settings.confidentialModeEnabled
            ? gt`To a person, or to a group for all its members.`
            : gt`Confidential mode is off for the org. Grants take effect once a Super Admin turns it on.`
        }
        control={
          <Select
            value=""
            disabled={admin.disabled || subjects.length === 0}
            onValueChange={(value) => {
              if (value) grant(value as string);
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Grant to`}>
              <SelectValue>{gt`Grant to…`}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {subjects.map((subject) => (
                <SelectItem key={subject.key} value={subject.key}>
                  {subject.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      {org.grants.confidential.map((g) => (
        <SettingsRow
          key={`${g.subjectType}:${g.subjectId}`}
          title={
            <span className="flex items-center gap-2">
              {g.subjectType === "group" ? groupName(g.subjectId) : personName(people, g.subjectId)}
              {g.subjectType === "group" ? (
                <Badge variant="outline">
                  <T context="noun, a user group">Group</T>
                </Badge>
              ) : null}
            </span>
          }
          control={
            <Button
              size="xs"
              variant="outline"
              disabled={admin.disabled}
              onClick={() =>
                void admin.act({
                  _tag: "revokeConfidential",
                  subjectType: g.subjectType,
                  subjectId: g.subjectId,
                })
              }
            >
              <T>Revoke</T>
            </Button>
          }
        />
      ))}
      <FailureNote failure={admin.failure} />
    </SettingsSection>
  );
}

function ComplianceOfficersSection({
  org,
  people,
  environmentId,
}: {
  readonly org: TeamRelayOrg;
  readonly people: ReadonlyArray<TeamRelayPerson> | null;
  readonly environmentId: EnvironmentId;
}) {
  const admin = useTeamRelayAdmin(environmentId);
  const gt = useGT();
  const officers = new Set(org.grants.compliance.map((g) => g.personId));
  const eligible = (people ?? []).filter(
    (person) =>
      person.status === "active" && !isRelayGuest(person.orgRole) && !officers.has(person.id),
  );
  return (
    <SettingsSection id="team-relay-compliance-officers" title={gt`Compliance Officers`}>
      <SettingsRow
        title={gt`Make someone a Compliance Officer`}
        description={gt`Officers can place legal holds, search and export. Being an Admin doesn't include this.`}
        control={
          <PersonPicker
            label={gt`Choose a person`}
            people={eligible}
            disabled={admin.disabled}
            onPick={(personId) => void admin.act({ _tag: "grantCompliance", personId })}
          />
        }
      />
      {org.grants.compliance.map((g) => (
        <SettingsRow
          key={g.personId}
          title={personName(people, g.personId)}
          control={
            <Button
              size="xs"
              variant="outline"
              disabled={admin.disabled}
              onClick={() => void admin.act({ _tag: "revokeCompliance", personId: g.personId })}
            >
              <T>Revoke</T>
            </Button>
          }
        />
      ))}
      <FailureNote failure={admin.failure} />
    </SettingsSection>
  );
}
