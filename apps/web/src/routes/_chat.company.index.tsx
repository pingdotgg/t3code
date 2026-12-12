import { createFileRoute } from "@tanstack/react-router";

import { CompaniesDirectoryPage } from "../components/companyHub/CompanyHomePage";

export const Route = createFileRoute("/_chat/company/")({
  component: CompaniesDirectoryPage,
});
