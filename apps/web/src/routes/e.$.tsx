import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import { fetchRemoteEnvironmentDescriptor } from "@t3tools/client-runtime/environment";
import * as Effect from "effect/Effect";
import { T, useGT } from "gt-react";

import { ConnectAgentSurface } from "../components/auth/ConnectAgentSurface";
import { PairingPendingSurface } from "../components/auth/PairingRouteSurface";
import { ScopedPairingSurface } from "../components/auth/ScopedPairingSurface";
import { Button } from "../components/ui/button";
import { StandalonePage, StandalonePageHeader } from "../components/ui/standalone-page";
import { runtime } from "../lib/runtime";

export const Route = createFileRoute("/e/$")({
  beforeLoad: ({ context }) => {
    if (!context.scopedEntry) throw notFound();
    return { entry: context.scopedEntry };
  },
  loader: ({ context: { entry }, abortController }) =>
    runtime.runPromise(
      fetchRemoteEnvironmentDescriptor({ httpBaseUrl: entry.baseUrl }).pipe(
        Effect.orElseSucceed(() => null),
      ),
      { signal: abortController.signal },
    ),
  pendingComponent: PairingPendingSurface,
  component: ScopedEntryView,
});

function ScopedEntryView() {
  const { entry } = Route.useRouteContext();
  const descriptor = Route.useLoaderData();
  const gt = useGT();

  if (descriptor === null) {
    return (
      <StandalonePage variant="silk">
        <StandalonePageHeader
          title={gt("Could not reach this environment. Try again.")}
          description={entry.baseUrl}
        />
        <div className="mt-6 flex flex-wrap gap-2">
          <Button size="sm" onClick={() => window.location.reload()}>
            <T>Try again</T>
          </Button>
          <Button size="sm" variant="outline" render={<Link to="/" replace />}>
            <T>Open app</T>
          </Button>
        </div>
      </StandalonePage>
    );
  }

  const host = {
    httpBaseUrl: entry.baseUrl,
    environmentId: descriptor.environmentId,
    label: descriptor.label,
  };
  const key = `${host.httpBaseUrl}:${host.environmentId}:${entry.kind}`;
  return entry.kind === "connect-agent" ? (
    <ConnectAgentSurface key={key} host={host} />
  ) : (
    <ScopedPairingSurface key={key} host={host} home={entry.kind === "home"} />
  );
}
