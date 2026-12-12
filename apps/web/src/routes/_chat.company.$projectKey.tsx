import { createFileRoute } from "@tanstack/react-router";

import { CompanyHomePage } from "../components/companyHub/CompanyHomePage";

export const Route = createFileRoute("/_chat/company/$projectKey")({
  component: CompanyProjectRoute,
});

function CompanyProjectRoute() {
  const { projectKey } = Route.useParams();
  return <CompanyHomePage projectKey={projectKey} />;
}
