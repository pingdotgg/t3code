import { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { useQuery } from "@tanstack/react-query";

import { useAdmin, useOrgFilter } from "../../lib/admin";
import { text } from "../../lib/formFields";
import { orgsQuery } from "../../lib/queries";
import { Badge } from "../ui/badge";
import { Select, type SelectOption } from "../ui/select";

/** Who a webhook or token belongs to: one organization, or the instance as a whole. */
export function HolderSelect() {
  const { isSuperadmin } = useAdmin();
  const [filter] = useOrgFilter();
  const { data: orgs = [] } = useQuery(orgsQuery);
  const options: ReadonlyArray<SelectOption<CabriCodeOrgId | null>> = [
    ...(isSuperadmin ? [{ value: null, label: "Whole instance" }] : []),
    ...orgs
      .filter(({ suspendedAt }) => suspendedAt === null)
      .map(({ id, name }) => ({ value: id, label: name })),
  ];
  const first = options.find(({ value }) => value === filter) ?? options[0];
  return (
    <Select
      label="Scope"
      name="orgId"
      options={options}
      {...(first && { defaultValue: first.value })}
    />
  );
}

export const holderOf = (fields: FormData) => {
  const orgId = text(fields, "orgId");
  return orgId === "" ? null : CabriCodeOrgId.make(orgId);
};

export function HolderName({ orgId }: { readonly orgId: CabriCodeOrgId | null }) {
  const { data: orgs } = useQuery(orgsQuery);
  if (orgId === null) return <Badge>Whole instance</Badge>;
  return orgs?.find(({ id }) => id === orgId)?.name ?? orgId;
}
