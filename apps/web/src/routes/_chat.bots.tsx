import { Outlet, createFileRoute } from "@tanstack/react-router";

function BotsRouteLayout() {
  return <Outlet />;
}

export const Route = createFileRoute("/_chat/bots")({
  component: BotsRouteLayout,
});
