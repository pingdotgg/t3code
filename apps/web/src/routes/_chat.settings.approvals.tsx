import { createFileRoute, Navigate } from "@tanstack/react-router";

function RetiredApprovalsRoute() {
  return <Navigate to="/kin" search={{ settings: "profile" }} replace />;
}

export const Route = createFileRoute("/_chat/settings/approvals")({
  component: RetiredApprovalsRoute,
});
