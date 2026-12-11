import { createFileRoute } from "@tanstack/react-router";
import { PlacementProfilesSettingsPanel } from "../components/settings/PlacementProfilesSettings";

export const Route = createFileRoute("/_chat/settings/profiles")({
  component: PlacementProfilesSettingsPanel,
});
