import { createFileRoute, useLocation } from "@tanstack/react-router";

import { ExtensionRouteView } from "../extensions/ExtensionRouteView";

function ExtensionPage() {
  const pathname = useLocation({ select: (location) => location.pathname });
  return <ExtensionRouteView pathname={pathname} placement="page" />;
}

export const Route = createFileRoute("/_chat/x/$")({
  component: ExtensionPage,
});
