import { createFileRoute } from "@tanstack/react-router";

import { LabServantPage } from "../components/labservant/LabServantPage";
import { readLabServantSearch } from "../components/labservant/labservantPage.logic";

export const Route = createFileRoute("/_chat/labservant")({
  validateSearch: readLabServantSearch,
  component: LabServantPage,
});
