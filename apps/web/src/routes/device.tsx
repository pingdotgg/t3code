import { createFileRoute, redirect } from "@tanstack/react-router";

import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { DeviceAuthorizationSurface } from "../components/auth/DeviceAuthorizationSurface";
import { isHostedStaticApp } from "../hostedPairing";

export const Route = createFileRoute("/device")({
  beforeLoad: () => {
    if (!isHostedStaticApp() || !hasCloudPublicConfig()) {
      throw redirect({ to: "/", replace: true });
    }
  },
  component: DeviceAuthorizationSurface,
});
