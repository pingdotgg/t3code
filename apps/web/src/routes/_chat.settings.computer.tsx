import { createFileRoute } from "@tanstack/react-router";
import { ComputerSettingsPanel } from "../components/settings/ComputerSettingsPanel";

export const Route = createFileRoute("/_chat/settings/computer")({
  component: ComputerSettingsPanel,
});
