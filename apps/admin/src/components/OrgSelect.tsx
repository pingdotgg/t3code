import type { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { useQuery } from "@tanstack/react-query";

import { useOrgFilter } from "../lib/admin";
import { orgsQuery } from "../lib/queries";
import { Select, type SelectOption } from "./ui/select";

export function OrgSelect({ hideLabel = false }: { readonly hideLabel?: boolean }) {
  const [orgId, setOrgId] = useOrgFilter();
  const { data: orgs } = useQuery(orgsQuery);
  const options: Array<SelectOption<CabriCodeOrgId | null>> = [
    { value: null, label: "All organizations" },
    ...(orgs ?? []).map(({ id, name }) => ({ value: id, label: name })),
  ];
  if (orgs && orgId && !orgs.some(({ id }) => id === orgId)) {
    options.push({ value: orgId, label: "Unknown organization" });
  }
  return (
    <Select
      label="Organization"
      hideLabel={hideLabel}
      className="w-52"
      options={options}
      value={orgId ?? null}
      onChange={(next) => setOrgId(next ?? undefined)}
    />
  );
}
