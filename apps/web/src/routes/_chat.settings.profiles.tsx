import { createFileRoute } from "@tanstack/react-router";

import { ProfilesSettings } from "../components/settings/ProfilesSettings";

function SettingsProfilesRoute() {
  return <ProfilesSettings />;
}

export const Route = createFileRoute("/_chat/settings/profiles")({
  component: SettingsProfilesRoute,
});
