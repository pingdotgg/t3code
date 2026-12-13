import { createFileRoute, Navigate } from "@tanstack/react-router";

export const Route = createFileRoute("/_chat/company/")({
  component: CompanyIndexRedirect,
});

function CompanyIndexRedirect() {
  return (
    <Navigate
      to="/settings/company"
      search={{ project: undefined, machine: undefined, checkout: undefined }}
      replace
    />
  );
}
