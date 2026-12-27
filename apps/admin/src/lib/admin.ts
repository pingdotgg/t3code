import type { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { createContext, use } from "react";

export interface Admin {
  readonly userId: string;
  readonly email: string;
  readonly isSuperadmin: boolean;
}

export const AdminContext = createContext<Admin | null>(null);

export function useAdmin(): Admin {
  const admin = use(AdminContext);
  if (admin === null) throw new Error("useAdmin needs a signed-in admin above it.");
  return admin;
}

const root = getRouteApi("__root__");

/** The org every page is narrowed to. It lives in the URL, which each navigation keeps. */
export function useOrgFilter() {
  const orgId = root.useSearch({ select: (search) => search.org });
  const navigate = useNavigate();
  const setOrgId = (org: CabriCodeOrgId | undefined) =>
    void navigate({ to: ".", search: (current) => ({ ...current, org }) });
  return [orgId, setOrgId] as const;
}
