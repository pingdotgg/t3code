import type { CabriCodeSsoGroupMapping } from "@t3tools/contracts/cabricodeAdmin";
import { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { useQuery } from "@tanstack/react-query";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { ORG_ROLES } from "../../lib/access";
import { orgsQuery } from "../../lib/queries";
import { Button } from "../ui/button";
import { Field, Input, LABEL } from "../ui/field";
import { Select } from "../ui/select";

const MAX_MAPPINGS = 200;
const MAPPED_ROLES = ORG_ROLES.flatMap(({ value, label }) =>
  value === "owner" ? [] : [{ value, label }],
);

/** The rows of `GroupMappings`: each field comes once per row, in the order they are shown. */
export const groupMappingsOf = (fields: FormData): ReadonlyArray<CabriCodeSsoGroupMapping> => {
  const orgIds = fields.getAll("mappedOrgId");
  const roles = fields.getAll("mappedRole");
  return fields.getAll("mappedGroup").map((groupName, index) => ({
    groupName: String(groupName).trim(),
    orgId: CabriCodeOrgId.make(String(orgIds[index])),
    role: MAPPED_ROLES.find(({ value }) => value === roles[index])?.value ?? "member",
  }));
};

export function GroupMappings({
  saved = [],
}: {
  readonly saved?: ReadonlyArray<CabriCodeSsoGroupMapping> | undefined;
}) {
  const { data: orgs = [] } = useQuery(orgsQuery);
  const [rows, setRows] = useState<
    ReadonlyArray<{ readonly id: number; readonly mapping?: CabriCodeSsoGroupMapping }>
  >(() => saved.map((mapping, id) => ({ id, mapping })));
  // The server takes no suspended organization that is not mapped already.
  const options = orgs
    .filter(
      ({ id, suspendedAt }) => suspendedAt === null || saved.some(({ orgId }) => orgId === id),
    )
    .map(({ id, name }) => ({ value: id, label: name }));
  const [first] = options;
  return (
    <fieldset className="flex min-w-0 flex-col gap-3">
      <legend className={`${LABEL} mb-1`}>Group mappings</legend>
      <p className="text-xs text-muted-foreground">
        Whoever signs in with one of these groups gets the role in that organization, the highest
        one if several match. Owners are never changed, and losing a group takes nobody out.
      </p>
      {rows.map(({ id, mapping }, index) => (
        <div
          key={id}
          role="group"
          aria-label={`Group mapping ${index + 1}`}
          className="grid items-end gap-2 rounded-lg border p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_6.5rem_auto] sm:rounded-none sm:border-0 sm:p-0"
        >
          <Field label="Group name">
            <Input
              name="mappedGroup"
              className="font-mono"
              defaultValue={mapping?.groupName}
              required
              maxLength={256}
              pattern=".*\S.*"
              autoComplete="off"
            />
          </Field>
          <Select
            label="Organization"
            name="mappedOrgId"
            options={options}
            {...((mapping ?? first) && { defaultValue: mapping?.orgId ?? first!.value })}
          />
          <Select
            label="Role"
            name="mappedRole"
            options={MAPPED_ROLES}
            defaultValue={mapping?.role ?? "member"}
          />
          <Button
            aria-label={`Remove group mapping ${index + 1}`}
            onClick={() => setRows(rows.filter((row) => row.id !== id))}
          >
            Remove
          </Button>
        </div>
      ))}
      <div>
        <Button
          size="sm"
          disabled={first === undefined || rows.length >= MAX_MAPPINGS}
          onClick={() => setRows([...rows, { id: Math.max(-1, ...rows.map(({ id }) => id)) + 1 }])}
        >
          <PlusIcon aria-hidden />
          Add mapping
        </Button>
      </div>
    </fieldset>
  );
}
