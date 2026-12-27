import { createFileRoute, redirect } from "@tanstack/react-router";

import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { AcceptInvitationSurface } from "../components/auth/AcceptInvitationSurface";
import { isHostedStaticApp } from "../hostedPairing";

export const Route = createFileRoute("/accept-invitation")({
  beforeLoad: () => {
    if (!isHostedStaticApp() || !hasCloudPublicConfig()) {
      throw redirect({ to: "/", replace: true });
    }
  },
  component: AcceptInvitationSurface,
});
