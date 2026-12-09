import { createFileRoute } from "@tanstack/react-router";

import { focusPageSearchFromUrl } from "../components/sidebar/mySprint.logic";
import { MySprintPage } from "../components/sprint/MySprintPage";

export const Route = createFileRoute("/_chat/my-sprint")({
  validateSearch: focusPageSearchFromUrl,
  component: function MySprintRoute() {
    return <MySprintPage search={Route.useSearch()} />;
  },
});
