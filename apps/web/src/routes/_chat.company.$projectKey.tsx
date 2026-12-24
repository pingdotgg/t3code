import { createFileRoute, Navigate } from "@tanstack/react-router";

export const Route = createFileRoute("/_chat/company/$projectKey")({
  component: CompanyProjectRedirect,
});

function CompanyProjectRedirect() {
  const { projectKey } = Route.useParams();
  return (
    <Navigate
      to="/settings/company"
      search={{ project: projectKey, machine: undefined, checkout: undefined }}
      replace
    />
  );
}
