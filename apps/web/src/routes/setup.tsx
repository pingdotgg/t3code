import { createFileRoute, redirect } from "@tanstack/react-router";

import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { CloudSetupSurface } from "../components/auth/CloudSetupSurface";
import { isHostedStaticApp } from "../hostedPairing";

export const Route = createFileRoute("/setup")({
  beforeLoad: () => {
    if (!isHostedStaticApp() || !hasCloudPublicConfig()) {
      throw redirect({ to: "/", replace: true });
    }
  },
  component: CloudSetupSurface,
});
