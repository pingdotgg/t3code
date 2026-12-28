import { createFileRoute, redirect } from "@tanstack/react-router";

import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { SharedThreadPage } from "../components/shared/SharedThreadPage";
import { isHostedStaticApp } from "../hostedPairing";

export const Route = createFileRoute("/shared/$snapshotId")({
  beforeLoad: () => {
    if (!isHostedStaticApp() || !hasCloudPublicConfig()) {
      throw redirect({ to: "/", replace: true });
    }
  },
  component: SharedThreadRoute,
});

function SharedThreadRoute() {
  return <SharedThreadPage snapshotId={Route.useParams().snapshotId} />;
}
