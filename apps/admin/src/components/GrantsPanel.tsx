import type {
  CabriCodeAdminEnvironment,
  CabriCodeEnvironmentGrant,
  CabriCodeEnvironmentGrantCreateInput,
} from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeOrgRole } from "@t3tools/contracts/cabricodeCloud";
import type { CabriCodeGrantAccessLevel } from "@t3tools/contracts/cabricodeEnvironment";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { ACCESS_LEVELS, ACCESS_TONES, ORG_ROLES } from "../lib/access";
import { callAdmin } from "../lib/adminApi";
import { grantsQuery, membersQuery } from "../lib/queries";
import { ConfirmButton } from "./ConfirmButton";
import { ErrorNotice, QueryState } from "./QueryState";
import { Timestamp } from "./Timestamp";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Select } from "./ui/select";
import { Cell, EmptyRow, Table } from "./ui/table";

type Environment = Pick<CabriCodeAdminEnvironment, "orgId" | "environmentId">;

const COLUMNS = ["Who", "Access", "Granted", ""];
const SUBJECT_TYPES = [
  { value: "user", label: "User" },
  { value: "role", label: "Role" },
] as const;

export const createGrant = (
  { orgId, environmentId }: Environment,
  payload: CabriCodeEnvironmentGrantCreateInput,
) => callAdmin((client) => client.grants.create({ params: { orgId, environmentId }, payload }));

export const revokeGrant = ({ orgId, environmentId }: Environment, grantId: string) =>
  callAdmin((client) => client.grants.revoke({ params: { orgId, environmentId, grantId } }));

function GrantForm({ environment }: { readonly environment: Environment }) {
  const members = useQuery(membersQuery(environment.orgId));
  const [subjectType, setSubjectType] = useState<"user" | "role">("user");
  const [userId, setUserId] = useState<string | null>(null);
  const [role, setRole] = useState<CabriCodeOrgRole>("member");
  const [accessLevel, setAccessLevel] = useState<CabriCodeGrantAccessLevel>("connect");
  const grant = useMutation({
    mutationFn: (input: CabriCodeEnvironmentGrantCreateInput) => createGrant(environment, input),
  });
  return (
    <form
      className="flex flex-col gap-3 rounded-md border border-border bg-background p-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (subjectType === "role") {
          grant.mutate({ subjectType, subjectId: role, accessLevel });
        } else if (userId !== null) {
          grant.mutate({ subjectType, subjectId: userId, accessLevel });
        }
      }}
    >
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-[6rem_minmax(0,1fr)_7rem]">
        <Select
          label="Grant to"
          options={SUBJECT_TYPES}
          value={subjectType}
          onChange={setSubjectType}
        />
        {subjectType === "role" ? (
          <Select label="Role" options={ORG_ROLES} value={role} onChange={setRole} />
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
          options={ACCESS_LEVELS}
          value={accessLevel}
          onChange={setAccessLevel}
        />
      </div>
      {grant.isError && <ErrorNotice error={grant.error} />}
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">
          A new grant replaces the one they already have.
        </p>
        <Button
          type="submit"
          variant="primary"
          disabled={grant.isPending || (subjectType === "user" && userId === null)}
        >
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
      : (members.data?.find((member) => member.userId === grant.subjectId)?.email ??
        grant.subjectId);
  return (
    <div className="flex flex-col gap-4">
      <p
        role="note"
        className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-pretty"
      >
        A grant lets someone find this environment and connect to it. The access level is recorded
        in the audit log, but the machine does not enforce it yet: until Phase 3, whoever connects
        can do everything its owner can. Revoking a grant refuses new connections at once, but one
        that is already open can stay active for up to 1 hour. To end it now, use Force unlink.
      </p>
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
                    {grant.subjectType === "role" ? "Role" : "User"}
                  </div>
                </Cell>
                <Cell>
                  <Badge tone={ACCESS_TONES[grant.accessLevel]}>{grant.accessLevel}</Badge>
                </Cell>
                <Cell>
                  <Timestamp value={grant.createdAt} />
                </Cell>
                <Cell className="text-right">
                  <ConfirmButton
                    label="Revoke"
                    accessibleLabel={`Revoke access of ${subjectName(grant)}`}
                    variant="danger"
                    title={`Revoke access of ${subjectName(grant)}?`}
                    description="They can no longer find or connect to this environment, unless another grant covers them. A connection they already opened can stay active for up to 1 hour, unless you force unlink the environment."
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
