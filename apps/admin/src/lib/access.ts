import type { CabriCodeOrgRole } from "@t3tools/contracts/cabricodeCloud";
import type { CabriCodeGrantAccessLevel } from "@t3tools/contracts/cabricodeEnvironment";

import type { Tone } from "../components/ui/badge";
import type { SelectOption } from "../components/ui/select";

export const ORG_ROLES: ReadonlyArray<SelectOption<CabriCodeOrgRole>> = [
  { value: "owner", label: "Owner" },
  { value: "admin", label: "Admin" },
  { value: "member", label: "Member" },
  { value: "viewer", label: "Viewer" },
];

export const ACCESS_LEVELS: ReadonlyArray<SelectOption<CabriCodeGrantAccessLevel>> = [
  { value: "connect", label: "Connect" },
  { value: "operate", label: "Operate" },
  { value: "admin", label: "Admin" },
];

export const ACCESS_TONES: Record<CabriCodeGrantAccessLevel, Tone> = {
  connect: "neutral",
  operate: "success",
  admin: "warning",
};
