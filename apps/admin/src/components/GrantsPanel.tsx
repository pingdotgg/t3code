import type {
  CabriCodeAdminEnvironment,
  CabriCodeEnvironmentGrant,
  CabriCodeEnvironmentGrantCreateInput,
  CabriCodeGrantSubject,
} from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeOrgRole } from "@t3tools/contracts/cabricodeCloud";
import type { CabriCodeGrantAccessLevel } from "@t3tools/contracts/cabricodeEnvironment";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { ACCESS_LEVELS, ACCESS_TONES, ORG_ROLES } from "../lib/access";
import { callAdmin } from "../lib/adminApi";
import { grantsQuery, membersQuery, orgSettingsQuery, teamsQuery } from "../lib/queries";
import { ConfirmButton } from "./ConfirmButton";
import { ErrorNotice, QueryState } from "./QueryState";
import { Timestamp } from "./Timestamp";
import { Alert } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Select, type SelectOption } from "./ui/select";
import { Cell, EmptyRow, Table } from "./ui/table";
import { toast } from "./ui/toast";

type Environment = Pick<CabriCodeAdminEnvironment, "orgId" | "environmentId">;

const COLUMNS = ["Who", "Access", "Granted", "Expires", ""];
const REVOKE_EFFECT =
  "Revoking a grant ends open connections immediately, or when the machine is next online. It does not stop turns or processes that are already running, or undo changes made on the machine.";
const SUBJECT_TYPES = [
  { value: "user", label: "User" },
  { value: "role", label: "Role" },
  { value: "team", label: "Team" },
] as const satisfies ReadonlyArray<SelectOption<CabriCodeGrantSubject["subjectType"]>>;
const SUBJECT_NAMES = Object.fromEntries(SUBJECT_TYPES.map(({ value, label }) => [value, label]));

const DURATIONS = [2, 24, 168, 720];
const inWords = (hours: number) => {
  const [count, unit] = hours > 24 && hours % 24 === 0 ? [hours / 24, "day"] : [hours, "hour"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
};

/** Those the org allows, its longest included. The server has the last word. */
export const durationOptions = (maxHours: number | null) => {
  const allowed =
    maxHours === null ? DURATIONS : [...DURATIONS.filter((hours) => hours < maxHours), maxHours];
  return [
    ...(maxHours === null ? [{ value: null, label: "No expiry" }] : []),
    ...allowed.map((hours) => ({ value: String(hours), label: inWords(hours) })),
  ];
};

export const createGrant = (
  { orgId, environmentId }: Environment,
  payload: CabriCodeEnvironmentGrantCreateInput,
) => callAdmin((client) => client.grants.create({ params: { orgId, environmentId }, payload }));

export const revokeGrant = ({ orgId, environmentId }: Environment, grantId: string) =>
  callAdmin((client) => client.grants.revoke({ params: { orgId, environmentId, grantId } }));

function GrantForm({ environment }: { readonly environment: Environment }) {
  const members = useQuery(membersQuery(environment.orgId));
  const teams = useQuery(teamsQuery(environment.orgId));
  const [subjectType, setSubjectType] = useState<CabriCodeGrantSubject["subjectType"]>("user");
  const [teamId, setTeamId] = useState<string | null>(null);
  const [userId, setUserId] = useState<string | null>(null);
  const [role, setRole] = useState<CabriCodeOrgRole>("member");
  const [accessLevel, setAccessLevel] = useState<CabriCodeGrantAccessLevel>("connect");
  const [picked, setPicked] = useState<string | null>(null);
  const settings = useQuery(orgSettingsQuery(environment.orgId));
  const maxHours = settings.data?.defaultGrantMaxHours ?? null;
  const sandboxOnly = settings.data?.enforceSandboxOnlySharing ?? false;
  const level = sandboxOnly ? "connect" : accessLevel;
  const durations = durationOptions(maxHours);
  const duration = (durations.find(({ value }) => value === picked) ?? durations[0]!).value;
  const grant = useMutation({
    mutationFn: (input: CabriCodeEnvironmentGrantCreateInput) => createGrant(environment, input),
    onSuccess: () => toast.success("Access granted"),
  });
  const subjectId = { user: userId, team: teamId, role }[subjectType];
  return (
    <form
      className="flex flex-col gap-3 rounded-xl border bg-card p-4 shadow-xs/5 dark:bg-input/32"
      onSubmit={(event) => {
        event.preventDefault();
        const terms = {
          accessLevel: level,
          expiresInHours: duration === null ? null : Number(duration),
        };
        if (subjectType === "role") {
          grant.mutate({ subjectType, subjectId: role, ...terms });
        } else if (subjectId !== null) {
          grant.mutate({ subjectType, subjectId, ...terms });
        }
      }}
    >
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-[6rem_minmax(0,1fr)_7rem_7rem]">
        <Select
          label="Grant to"
          options={SUBJECT_TYPES}
          value={subjectType}
          onChange={setSubjectType}
        />
        {subjectType === "role" ? (
          <Select label="Role" options={ORG_ROLES} value={role} onChange={setRole} />
        ) : subjectType === "team" ? (
          <Select
            label="Team"
            placeholder={
              teams.isError
                ? "Could not load teams"
                : teams.data?.length === 0
                  ? "No teams yet"
                  : "Choose a team"
            }
            options={(teams.data ?? []).map(({ id, name }) => ({ value: id, label: name }))}
            value={teamId}
            onChange={setTeamId}
            disabled={teams.data?.length === 0}
          />
        ) : (
          <Select
            label="Member"
            placeholder={members.isError ? "Could not load members" : "Choose a member"}
            options={(members.data ?? []).map((member) => ({
              value: member.userId,
              label: member.email,
            }))}
            value={userId}
            onChange={setUserId}
          />
        )}
        <Select
          label="Access level"
          options={
            sandboxOnly ? ACCESS_LEVELS.filter(({ value }) => value === "connect") : ACCESS_LEVELS
          }
          value={level}
          onChange={setAccessLevel}
        />
        <Select label="Duration" options={durations} value={duration} onChange={setPicked} />
      </div>
      {grant.isError && <ErrorNotice error={grant.error} />}
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">
          A new grant replaces the one they already have.
          {maxHours !== null && ` Grants in this organization expire within ${inWords(maxHours)}.`}
          {sandboxOnly &&
            " This organization enforces sandbox-only sharing, so only Connect can be granted, and Operate and Admin grants below do not work."}
        </p>
        <Button type="submit" variant="primary" disabled={grant.isPending || subjectId === null}>
          Grant access
        </Button>
      </div>
    </form>
  );
}

/** Who may reach one environment, besides its owner. */
export function GrantsPanel({ environment }: { readonly environment: Environment }) {
  const grants = useQuery(grantsQuery(environment.orgId, environment.environmentId));
  const members = useQuery(membersQuery(environment.orgId));
  const subjectName = (grant: CabriCodeEnvironmentGrant) =>
    grant.subjectType === "role"
      ? `Every ${grant.subjectId}`
      : grant.subjectType === "team"
        ? grant.subjectLabel
        : (members.data?.find((member) => member.userId === grant.subjectId)?.email ??
          grant.subjectId);
  return (
    <div className="flex flex-col gap-4">
      <Alert role="note" tone="warning" className="text-xs">
        Connect is read-only: it shows this environment&apos;s threads and changes nothing. Operate
        and Admin can run commands on the machine as the OS user that hosts it, so give them only to
        people you trust with that account. {REVOKE_EFFECT}
      </Alert>
      <GrantForm environment={environment} />
      <QueryState query={grants}>
        {(rows) => (
          <Table label="Active grants" columns={COLUMNS}>
            {rows.length === 0 && (
              <EmptyRow columns={COLUMNS.length}>Only its owner can reach it.</EmptyRow>
            )}
            {rows.map((grant) => (
              <tr key={grant.id}>
                <Cell>
                  <div className="max-w-52 truncate font-medium">{subjectName(grant)}</div>
                  <div className="text-xs text-muted-foreground">
                    {SUBJECT_NAMES[grant.subjectType]}
                  </div>
                </Cell>
                <Cell>
                  <Badge tone={ACCESS_TONES[grant.accessLevel]}>{grant.accessLevel}</Badge>
                </Cell>
                <Cell>
                  <Timestamp value={grant.createdAt} />
                </Cell>
                <Cell>
                  {grant.expiresAt === null ? (
                    <Badge>Permanent</Badge>
                  ) : (
                    <Timestamp value={grant.expiresAt} />
                  )}
                </Cell>
                <Cell className="text-right">
                  <ConfirmButton
                    label="Revoke"
                    accessibleLabel={`Revoke access of ${subjectName(grant)}`}
                    variant="danger"
                    title={`Revoke access of ${subjectName(grant)}?`}
                    description={`They can no longer find or connect to this environment, unless another grant covers them. ${REVOKE_EFFECT}`}
                    successMessage="Access revoked"
                    onConfirm={() => revokeGrant(environment, grant.id)}
                  />
                </Cell>
              </tr>
            ))}
          </Table>
        )}
      </QueryState>
    </div>
  );
}
