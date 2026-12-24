import { createFileRoute } from "@tanstack/react-router";

import { MinecraftModsPage } from "../components/minecraft/MinecraftModsPage";

export const Route = createFileRoute("/_chat/minecraft-mods")({
  component: MinecraftModsPage,
});
