import { createFileRoute, Outlet, useLocation } from "@tanstack/react-router";
import { T } from "gt-react";
import { useEnvironments } from "~/state/environments";
import { PairingRouteSurface } from "~/components/auth/PairingRouteSurface";
import { TvShell } from "~/components/tv/TvShell";
import { TvButton } from "~/components/tv/TvControls";
import { AddEnvironmentDialog } from "~/components/settings/AddEnvironmentDialog";
import { useState } from "react";

export const Route = createFileRoute("/tv")({ component: TvRoute });

function TvRoute() {
  const { authGateState } = Route.useRouteContext();
  if (authGateState.status === "requires-auth") {
    return (
      <TvShell paired={false}>
        <div className="grid min-h-0 w-full place-items-center overflow-auto scrollbar-gutter-both [&_button]:min-h-12 [&_input]:min-h-12 [&_input]:text-tv-base">
          <PairingRouteSurface
            auth={authGateState.auth}
            onAuthenticated={() => window.location.reload()}
            {...(authGateState.errorMessage
              ? { initialErrorMessage: authGateState.errorMessage }
              : {})}
          />
        </div>
      </TvShell>
    );
  }
  if (authGateState.status === "hosted-static") return <HostedTvRoute />;
  return (
    <TvShell>
      <Outlet />
    </TvShell>
  );
}

function HostedTvRoute() {
  const { isReady, environments } = useEnvironments();
  const settings = useLocation({ select: ({ pathname }) => pathname === "/tv/settings" });
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!settings && isReady && !environments.some((environment) => environment.entry.enabled)) {
    return (
      <TvShell paired={false}>
        <section className="m-auto space-y-4 p-6 text-center">
          <h1 className="text-3xl font-semibold">
            <T>Pair this TV</T>
          </h1>
          <p>
            <T>Connect to the host that runs your agents.</T>
          </p>
          <TvButton silk onClick={() => setAdding(true)}>
            <T>Connect to a host</T>
          </TvButton>
          {adding ? (
            <AddEnvironmentDialog
              open
              routeTarget={null}
              error={error}
              savedEnvironments={environments}
              onOpenChange={setAdding}
              onErrorChange={setError}
            />
          ) : null}
        </section>
      </TvShell>
    );
  }
  return (
    <TvShell>
      <Outlet />
    </TvShell>
  );
}
