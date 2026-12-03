import { createFileRoute } from "@tanstack/react-router";

import { JarvisTodayPage } from "../components/jarvis/JarvisTodayPage";

export const Route = createFileRoute("/_chat/jarvis")({
  component: JarvisTodayPage,
});
