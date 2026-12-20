import { createFileRoute } from "@tanstack/react-router";

import { BobalyticsPage } from "../components/bobalytics/BobalyticsPage";

export const Route = createFileRoute("/_chat/bobalytics")({
  component: BobalyticsPage,
});
