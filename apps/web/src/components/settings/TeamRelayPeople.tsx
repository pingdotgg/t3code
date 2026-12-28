import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  TeamRelayAdminAction,
  TeamRelayOrgRole,
  TeamRelayPerson,
} from "@t3tools/contracts/teamRelay";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { useState } from "react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { isRelayAdmin } from "./teamRelay.logic";
import {
  ConfirmActionButton,
  FailureNote,
  LoadFailedRow,
  ROLE_LABELS,
  ROLES,
  useTeamRelayAdmin,
} from "./teamRelayCommon";

/** Roles this caller may give, per the relay's rules; the relay checks again. */
const assignableRoles = (myRole: TeamRelayOrgRole) =>
  myRole === "super_admin" ? ROLES : ROLES.filter((role) => !isRelayAdmin(role));

export function PeopleSection({
  environmentId,
  people,
  myRole,
  myPersonId,
}: {
  readonly environmentId: EnvironmentId;
  readonly people: {
    readonly data: ReadonlyArray<TeamRelayPerson> | null;
    readonly isPending: boolean;
    readonly error: string | null;
    readonly refresh: () => void;
  };
  readonly myRole: TeamRelayOrgRole;
  readonly myPersonId: string;
}) {
  const gt = useGT();
  const { act, failure, disabled } = useTeamRelayAdmin(environmentId);

  return (
    <SettingsSection id="team-relay-people" title={gt`People`}>
      <AddPersonRow myRole={myRole} mode="add" disabled={disabled} onAdd={act} />
      <FailureNote failure={failure} />
      {people.data === null && people.isPending ? (
        <div className="grid gap-3 px-4 py-3">
          <Skeleton className="h-8 w-full" />
        </div>
      ) : people.data === null ? (
        <LoadFailedRow
          title={gt`Could not load people`}
          error={people.error}
          onRetry={people.refresh}
        />
      ) : (
        people.data.map((person) => (
          <PersonRow
            key={person.id}
            person={person}
            myRole={myRole}
            isMe={person.id === myPersonId}
            disabled={disabled}
            onAct={act}
          />
        ))
      )}
    </SettingsSection>
  );
}

function PersonRow({
  person,
  myRole,
  isMe,
  disabled,
  onAct,
}: {
  readonly person: TeamRelayPerson;
  readonly myRole: TeamRelayOrgRole;
  readonly isMe: boolean;
  readonly disabled: boolean;
  readonly onAct: (action: TeamRelayAdminAction) => Promise<boolean>;
}) {
  const gt = useGT();
  const messages = useMessages();
  // Admins manage Members and guests only; Super Admins manage everyone.
  const manageable = myRole === "super_admin" || !isRelayAdmin(person.orgRole);
  const activeKeys = person.keys.filter((key) => key.revokedAt === null).length;
  const roles = assignableRoles(myRole);
  return (
    <SettingsRow
      title={
        <span className="flex items-center gap-2">
          {person.displayName}
          {person.status === "deactivated" ? (
            <Badge variant="outline">
              <T>Deactivated</T>
            </Badge>
          ) : null}
        </span>
      }
      description={gt`${{ email: person.email }} · ${plural({ count: activeKeys }, { one: part`${{ count: activeKeys }} active key`, other: part`${{ count: activeKeys }} active keys` })}`}
      control={
        <div className="flex items-center gap-2">
          <Select
            value={person.orgRole}
            disabled={disabled || !manageable || isMe}
            onValueChange={(value) => {
              if (value && value !== person.orgRole)
                void onAct({
                  _tag: "setRole",
                  personId: person.id,
                  orgRole: value as TeamRelayOrgRole,
                });
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Role for ${{ name: person.displayName }}`}>
              <SelectValue>{messages(ROLE_LABELS[person.orgRole])}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {(roles.includes(person.orgRole) ? roles : [person.orgRole, ...roles]).map((role) => (
                <SelectItem key={role} value={role}>
                  {messages(ROLE_LABELS[role])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          {person.status === "active" ? (
            <ConfirmActionButton
              label={<T>Deactivate</T>}
              title={gt`Deactivate ${{ name: person.displayName }}?`}
              description={gt`They're signed out everywhere: their keys are revoked and their T3 servers lose relay access. Their messages stay. Reactivate brings the account back, and they sign in again for a new key.`}
              disabled={disabled || !manageable || isMe}
              onConfirm={() => void onAct({ _tag: "deactivate", personId: person.id })}
            />
          ) : (
            <Button
              size="xs"
              variant="outline"
              disabled={disabled || !manageable}
              onClick={() => void onAct({ _tag: "reactivate", personId: person.id })}
            >
              <T>Reactivate</T>
            </Button>
          )}
        </div>
      }
    />
  );
}

/** A Member's way to invite: directly, or as a request an Admin decides. */
export function InviteSection({
  environmentId,
  mode,
}: {
  readonly environmentId: EnvironmentId;
  readonly mode: "add" | "request";
}) {
  const gt = useGT();
  const { act, failure, disabled } = useTeamRelayAdmin(environmentId);
  const [requested, setRequested] = useState(false);
  const onAdd = async (action: TeamRelayAdminAction) => {
    setRequested(false);
    const ok = await act(action);
    if (ok && action._tag === "requestInvite") setRequested(true);
    return ok;
  };
  return (
    <SettingsSection id="team-relay-invite" title={gt`Invite someone`}>
      <AddPersonRow myRole="member" mode={mode} disabled={disabled} onAdd={onAdd} />
      <FailureNote failure={failure} />
      {requested ? (
        <p className="px-4 py-2 text-muted-foreground text-xs" role="status">
          <T>Request sent. An Admin will approve or decline it.</T>
        </p>
      ) : null}
    </SettingsSection>
  );
}

function AddPersonRow({
  myRole,
  mode,
  disabled,
  onAdd,
}: {
  readonly myRole: TeamRelayOrgRole;
  readonly mode: "add" | "request";
  readonly disabled: boolean;
  readonly onAdd: (action: TeamRelayAdminAction) => Promise<boolean>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<TeamRelayOrgRole>("member");
  const ready = /^[^\s@]+@[^\s@]+$/.test(email.trim()) && name.trim() !== "";
  const submit = async () => {
    if (!ready) return;
    if (
      await onAdd({
        _tag: mode === "add" ? "addPerson" : "requestInvite",
        email: email.trim(),
        displayName: name.trim(),
        orgRole: role,
      })
    ) {
      setEmail("");
      setName("");
    }
  };
  return (
    <SettingsRow
      title={mode === "add" ? gt`Add a person` : gt`Request an invite`}
      description={
        mode === "add"
          ? gt`They sign in with Google, or an Admin adds their key.`
          : gt`Your org's invites are by request. An Admin approves it before they can sign in.`
      }
      control={
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          <div className="w-full sm:w-48">
            <Input
              aria-label={gt`Email`}
              placeholder={gt`Email`}
              value={email}
              onChange={(e) => setEmail(e.currentTarget.value)}
            />
          </div>
          <div className="w-full sm:w-36">
            <Input
              aria-label={gt`Name`}
              placeholder={gt`Name`}
              value={name}
              onChange={(e) => setName(e.currentTarget.value)}
            />
          </div>
          <Select
            value={role}
            onValueChange={(value) => value && setRole(value as TeamRelayOrgRole)}
          >
            <SelectTrigger size="sm" aria-label={gt`Role`}>
              <SelectValue>{messages(ROLE_LABELS[role])}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {assignableRoles(myRole).map((option) => (
                <SelectItem key={option} value={option}>
                  {messages(ROLE_LABELS[option])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Button size="xs" disabled={disabled || !ready} onClick={() => void submit()}>
            {mode === "add" ? <T>Add</T> : <T>Request invite</T>}
          </Button>
        </div>
      }
    />
  );
}
