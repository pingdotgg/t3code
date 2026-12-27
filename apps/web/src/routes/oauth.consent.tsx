import { createFileRoute, redirect } from "@tanstack/react-router";

import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { OAuthConsentSurface } from "../components/auth/OAuthConsentSurface";
import { isHostedStaticApp } from "../hostedPairing";

export const Route = createFileRoute("/oauth/consent")({
  beforeLoad: () => {
    if (!isHostedStaticApp() || !hasCloudPublicConfig()) {
      throw redirect({ to: "/", replace: true });
    }
  },
  component: OAuthConsentSurface,
});
