import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { RefreshCwIcon } from "lucide-react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { Button } from "./components/ui/button";
import "./index.css";
import { callAdmin } from "./lib/adminApi";

function Overview() {
  const overview = useQuery({
    queryKey: ["admin", "overview"],
    queryFn: ({ signal }) => callAdmin((client) => client.overview.get({ query: {} }), signal),
  });
  if (overview.isPending) return <p className="text-muted-foreground">Loading…</p>;
  if (overview.isError) {
    return (
      <div role="alert" className="flex flex-col items-start gap-3">
        <p>{overview.error.message}</p>
        <Button onClick={() => void overview.refetch()} disabled={overview.isFetching}>
          <RefreshCwIcon aria-hidden />
          Try again
        </Button>
      </div>
    );
  }
  const { counts } = overview.data;
  return (
    <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
      {(
        [
          ["Organizations", counts.orgs],
          ["Users", counts.users],
          ["Environments", counts.environments],
          ["Online tunnels", counts.onlineTunnels],
          ["Active grants", counts.activeGrants],
          ["Recent audit events", counts.recentAuditEvents],
        ] as const
      ).map(([label, count]) => (
        <div key={label} className="rounded-lg border border-border p-4">
          <dt className="text-sm text-muted-foreground">{label}</dt>
          <dd className="text-2xl font-semibold tabular-nums">{count}</dd>
        </div>
      ))}
    </dl>
  );
}

const rootRoute = createRootRoute({
  component: () => (
    <main className="mx-auto flex max-w-5xl flex-col gap-6 p-6">
      <h1 className="text-xl font-semibold">CabriCode Admin</h1>
      <Outlet />
    </main>
  ),
});
const overviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: Overview,
});
const router = createRouter({ routeTree: rootRoute.addChildren([overviewRoute]) });
declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

// A refusal is an answer, so only the reader asks again.
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
