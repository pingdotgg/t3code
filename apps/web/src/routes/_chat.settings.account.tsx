import { createFileRoute, Navigate, redirect } from "@tanstack/react-router";

import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { AccountSettingsPanel } from "../components/settings/AccountSettingsPanel";

function SettingsAccountRoute() {
  if (!hasCloudPublicConfig()) return <Navigate to="/settings/general" replace />;
  return <AccountSettingsPanel />;
}

export const Route = createFileRoute("/_chat/settings/account")({
  beforeLoad: () => {
    if (!hasCloudPublicConfig()) {
      throw redirect({ to: "/settings/general", replace: true });
    }
  },
  component: SettingsAccountRoute,
});
