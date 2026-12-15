import { createFileRoute } from "@tanstack/react-router";

import { InboxSettingsPanel } from "../components/settings/InboxSettingsPanel";

export const Route = createFileRoute("/_chat/settings/inbox")({
  component: InboxSettingsPanel,
});
