import { createFileRoute, redirect } from "@tanstack/react-router";

import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { CloudSignInSurface } from "../components/auth/CloudSignInSurface";
import { isHostedStaticApp } from "../hostedPairing";

export const Route = createFileRoute("/sign-in")({
  beforeLoad: () => {
    if (!isHostedStaticApp() || !hasCloudPublicConfig()) {
      throw redirect({ to: "/", replace: true });
    }
  },
  component: CloudSignInSurface,
});
