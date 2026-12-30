import type {
  CabriCodeAdminOrg,
  CabriCodeAdminTeam,
  CabriCodeAdminTeamMember,
  CabriCodeTeamRole,
} from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { useMutation, useQuery } from "@tanstack/react-query";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { useAdmin } from "../lib/admin";
import { callAdmin } from "../lib/adminApi";
import { text } from "../lib/formFields";
import { membersQuery, teamMembersQuery, teamsQuery } from "../lib/queries";
import { ConfirmButton } from "./ConfirmButton";
import { FormDialog } from "./FormDialog";
import { ErrorNotice, QueryState } from "./QueryState";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Field, Input, NameField, Textarea } from "./ui/field";
import { Select, type SelectOption } from "./ui/select";
import { Cell, EmptyRow, Table } from "./ui/table";
import { toast } from "./ui/toast";

const TEAM_COLUMNS = ["Team", "Members", ""];
const MEMBER_COLUMNS = ["Member", "Team role", "Organization role", ""];
const TEAM_ROLES: ReadonlyArray<SelectOption<CabriCodeTeamRole>> = [
  { value: "lead", label: "Lead" },
  { value: "member", label: "Member" },
];

interface TeamParams {
  readonly orgId: CabriCodeOrgId;
  readonly teamId: string;
}

const teamInput = (fields: FormData) => {
  const slug = text(fields, "slug");
  return {
    name: text(fields, "name"),
    ...(slug && { slug }),
    description: text(fields, "description") || null,
  };
};

export const createTeam = (orgId: CabriCodeOrgId, fields: FormData) =>
  callAdmin((client) => client.teams.create({ params: { orgId }, payload: teamInput(fields) }));

export const updateTeam = (params: TeamParams, fields: FormData) =>
  callAdmin((client) => client.teams.update({ params, payload: teamInput(fields) }));

export const deleteTeam = (params: TeamParams) =>
  callAdmin((client) => client.teams.delete({ params }));

export const addTeamMember = (
  params: TeamParams,
  payload: { readonly userId: string; readonly role: CabriCodeTeamRole },
) => callAdmin((client) => client.teams.addMember({ params, payload }));

export const setTeamRole = (params: TeamParams, userId: string, role: CabriCodeTeamRole) =>
  callAdmin((client) =>
    client.teams.setMemberRole({ params: { ...params, userId }, payload: { role } }),
  );

export const removeTeamMember = (params: TeamParams, userId: string) =>
  callAdmin((client) => client.teams.removeMember({ params: { ...params, userId } }));

function TeamFields({ team }: { readonly team?: CabriCodeAdminTeam }) {
  return (
    <>
      <NameField defaultValue={team?.name} />
      <Field label={team ? "Slug" : "Slug (optional)"}>
        <Input
          name="slug"
          defaultValue={team?.slug}
          required={team !== undefined}
          maxLength={100}
          placeholder={team ? undefined : "Made from the name"}
          autoComplete="off"
        />
      </Field>
      <Field label="Description (optional)">
        <Textarea name="description" defaultValue={team?.description ?? ""} maxLength={500} />
      </Field>
    </>
  );
}

function AddMemberForm({
  params,
  members,
}: {
  readonly params: TeamParams;
  readonly members: ReadonlyArray<CabriCodeAdminTeamMember>;
}) {
  const orgMembers = useQuery(membersQuery(params.orgId));
  const [userId, setUserId] = useState<string | null>(null);
  const [role, setRole] = useState<CabriCodeTeamRole>("member");
  const inTeam = new Set(members.map((member) => member.userId));
  const candidates = (orgMembers.data ?? []).filter((member) => !inTeam.has(member.userId));
  const add = useMutation({
    mutationFn: (input: { readonly userId: string; readonly role: CabriCodeTeamRole }) =>
      addTeamMember(params, input),
    onSuccess: () => {
      setUserId(null);
      toast.success("Member added to the team");
    },
  });
  const placeholder = orgMembers.isError
    ? "Could not load members"
    : orgMembers.data && candidates.length === 0
      ? "Everyone is in this team"
      : "Choose a member";
  return (
    <form
      className="flex flex-col gap-3 rounded-xl border bg-card p-4 shadow-xs/5"
      onSubmit={(event) => {
        event.preventDefault();
        if (userId !== null) add.mutate({ userId, role });
      }}
    >
      <div className="flex flex-wrap items-end gap-3">
        <Select
          label="Add member"
          className="min-w-52 flex-1"
          placeholder={placeholder}
          options={candidates.map((member) => ({ value: member.userId, label: member.email }))}
          value={userId}
          onChange={setUserId}
          disabled={candidates.length === 0}
        />
        <Select
          label="Team role"
          className="w-28"
          options={TEAM_ROLES}
          value={role}
          onChange={setRole}
        />
        <Button type="submit" variant="primary" disabled={add.isPending || userId === null}>
          Add to team
        </Button>
      </div>
      {add.isError && <ErrorNotice error={add.error} />}
    </form>
  );
}

function TeamMemberRow({
  params,
  member,
  readOnly,
  onRoleError,
}: {
  readonly params: TeamParams;
  readonly member: CabriCodeAdminTeamMember;
  readonly readOnly: boolean;
  readonly onRoleError: (error: unknown) => void;
}) {
  const { userId } = useAdmin();
  const setRole = useMutation({
    mutationFn: (role: CabriCodeTeamRole) => setTeamRole(params, member.userId, role),
    onMutate: () => onRoleError(null),
    onSuccess: () => toast.success("Team role updated"),
    onError: onRoleError,
  });
  return (
    <tr>
      <Cell>
        <div className="flex items-center gap-2">
          <span className="font-medium">{member.name}</span>
          {member.userId === userId && <Badge>You</Badge>}
          {member.banned && <Badge tone="danger">Banned</Badge>}
        </div>
        <div className="text-xs text-muted-foreground">{member.email}</div>
      </Cell>
      <Cell>
        <Select
          label={`Team role of ${member.email}`}
          hideLabel
          className="w-28"
          options={TEAM_ROLES}
          value={setRole.isPending ? setRole.variables : member.role}
          onChange={(role) => {
            if (role !== member.role) setRole.mutate(role);
          }}
          disabled={readOnly || setRole.isPending}
        />
      </Cell>
      <Cell>
        <Badge>{member.orgRole}</Badge>
      </Cell>
      <Cell className="text-right">
        <ConfirmButton
          label="Remove"
          accessibleLabel={`Remove ${member.email} from the team`}
          variant="danger"
          disabled={readOnly}
          title={`Remove ${member.email} from the team?`}
          description="They lose what was granted to the team, and their connections to those environments end. They stay in the organization."
          successMessage="Member removed from the team"
          onConfirm={() => removeTeamMember(params, member.userId)}
        />
      </Cell>
    </tr>
  );
}

export function TeamMembers({
  team,
  readOnly,
}: {
  readonly team: CabriCodeAdminTeam;
  readonly readOnly: boolean;
}) {
  const params = { orgId: team.orgId, teamId: team.id };
  const members = useQuery(teamMembersQuery(params));
  const [roleError, setRoleError] = useState<unknown>(null);
  return (
    <section aria-label={`Members of ${team.name}`} className="flex flex-col gap-3">
      <h3 className="text-sm font-semibold wrap-break-word">Members of {team.name}</h3>
      {roleError !== null && <ErrorNotice error={roleError} />}
      <QueryState query={members}>
        {(rows) => (
          <>
            {!readOnly && <AddMemberForm params={params} members={rows} />}
            <Table label={`Members of ${team.name}`} columns={MEMBER_COLUMNS}>
              {rows.length === 0 && (
                <EmptyRow columns={MEMBER_COLUMNS.length}>Nobody is in this team yet.</EmptyRow>
              )}
              {rows.map((member) => (
                <TeamMemberRow
                  key={member.userId}
                  params={params}
                  member={member}
                  readOnly={readOnly}
                  onRoleError={setRoleError}
                />
              ))}
            </Table>
          </>
        )}
      </QueryState>
    </section>
  );
}

export function TeamsPanel({
  org,
}: {
  readonly org: Pick<CabriCodeAdminOrg, "id" | "suspendedAt">;
}) {
  const teams = useQuery(teamsQuery(org.id));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const readOnly = org.suspendedAt !== null;
  const selected = teams.data?.find(({ id }) => id === selectedId);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-prose text-muted-foreground">
          {readOnly
            ? "Teams are read-only while the organization is suspended."
            : "Group members, then share an environment with the whole team at once."}
        </p>
        <FormDialog
          label="Create team"
          icon={<PlusIcon aria-hidden />}
          variant="primary"
          disabled={readOnly}
          title="Create team"
          description="It starts empty. Add its members afterwards."
          successMessage="Team created"
          onSubmit={(fields) => createTeam(org.id, fields)}
          onSaved={({ id }) => setSelectedId(id)}
        >
          <TeamFields />
        </FormDialog>
      </div>
      <QueryState query={teams}>
        {(rows) => (
          <Table label="Teams" columns={TEAM_COLUMNS}>
            {rows.length === 0 && (
              <EmptyRow columns={TEAM_COLUMNS.length}>There is no team yet.</EmptyRow>
            )}
            {rows.map((team) => (
              <tr key={team.id} className={team.id === selectedId ? "bg-accent" : undefined}>
                <Cell>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium wrap-anywhere">{team.name}</span>
                    <Badge mono>{team.slug}</Badge>
                  </div>
                  {team.description !== null && (
                    <div className="max-w-prose text-xs wrap-anywhere text-muted-foreground">
                      {team.description}
                    </div>
                  )}
                </Cell>
                <Cell className="tabular-nums">{team.memberCount}</Cell>
                <Cell>
                  <div className="flex justify-end gap-2">
                    <Button
                      size="sm"
                      aria-label={`Members of ${team.name}`}
                      aria-expanded={team.id === selectedId}
                      onClick={() => setSelectedId(team.id === selectedId ? null : team.id)}
                    >
                      Members
                    </Button>
                    <FormDialog
                      label="Edit"
                      accessibleLabel={`Edit ${team.name}`}
                      size="sm"
                      disabled={readOnly}
                      title={`Edit ${team.name}`}
                      description="Its members and what it was granted stay as they are."
                      submitLabel="Save"
                      successMessage="Team updated"
                      onSubmit={(fields) => updateTeam({ orgId: org.id, teamId: team.id }, fields)}
                    >
                      <TeamFields team={team} />
                    </FormDialog>
                    <ConfirmButton
                      label="Delete"
                      accessibleLabel={`Delete ${team.name}`}
                      variant="danger"
                      disabled={readOnly}
                      title={`Delete ${team.name}?`}
                      description="Its skills are deleted, everything granted to it is revoked, and connections to those environments end. Its members stay in the organization."
                      successMessage="Team deleted"
                      onConfirm={() => {
                        // Closed first: the refresh that follows would ask for a deleted team's members.
                        if (team.id === selectedId) setSelectedId(null);
                        return deleteTeam({ orgId: org.id, teamId: team.id });
                      }}
                    />
                  </div>
                </Cell>
              </tr>
            ))}
          </Table>
        )}
      </QueryState>
      {selected && <TeamMembers key={selected.id} team={selected} readOnly={readOnly} />}
    </div>
  );
}
