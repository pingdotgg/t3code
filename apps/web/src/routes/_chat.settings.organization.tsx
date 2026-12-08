import { createFileRoute } from "@tanstack/react-router";

import { CompanyPolicyPage } from "../plana/CompanyPolicyPage";

export const Route = createFileRoute("/_chat/settings/organization")({
  component: CompanyPolicyPage,
});
