import { useAtomValue } from "@effect/atom-react";
import { connectionRoutes, routeHttpBaseUrl } from "@t3tools/client-runtime/connection";
import { environmentAddressKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { Link, Navigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { connectPairing } from "../../connection/onboarding";
import { useAtomCommand } from "../../state/use-atom-command";
import { scopedPairingCode, stripScopedPairingCode } from "../../y3ConnectEntry";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";
import { PairingPendingSurface } from "./PairingRouteSurface";

export function ScopedPairingSurface({
  host,
  home,
}: {
  readonly host: {
    readonly httpBaseUrl: string;
    readonly environmentId: EnvironmentId;
    readonly label: string;
  };
  readonly home: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const connect = useAtomCommand(connectPairing, { reportFailure: false });
  const [credential, setCredential] = useState(() =>
    scopedPairingCode(new URL(window.location.href)),
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [paired, setPaired] = useState(false);
  const saved = catalog.entries.get(host.environmentId);
  const alreadyPaired =
    saved !== undefined &&
    connectionRoutes(saved).some((route) => {
      const address = routeHttpBaseUrl(route);
      return address !== null && environmentAddressKey(address) === host.httpBaseUrl;
    });

  if (home && !catalog.isReady) return <PairingPendingSurface />;
  if (paired || (home && credential === "" && alreadyPaired)) {
    return <Navigate to="/" search={{ machine: host.environmentId }} replace />;
  }

  return (
    <StandalonePage variant="silk">
      <StandalonePageHeader title={host.label} description={host.httpBaseUrl} />
      <form
        className="mt-6 space-y-4"
        onSubmit={async (event) => {
          event.preventDefault();
          if (pending || !credential.trim()) return;
          setPending(true);
          setError(null);
          const url = stripScopedPairingCode(new URL(window.location.href));
          window.history.replaceState(window.history.state, "", url.href);
          const result = await connect({
            host: host.httpBaseUrl,
            pairingCode: credential,
            confirmedEnvironmentId: host.environmentId,
          });
          setPending(false);
          if (result._tag === "Success") setPaired(true);
          else
            setError(
              thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
                gt("Authentication failed."),
            );
        }}
      >
        <div className="space-y-2">
          <label htmlFor="scoped-pairing-token" className="text-sm font-medium">
            <T>Pairing token</T>
          </label>
          <Input
            id="scoped-pairing-token"
            autoCapitalize="none"
            autoComplete="one-time-code"
            disabled={pending}
            onChange={(event) => setCredential(event.currentTarget.value)}
            placeholder={gt("Paste a one-time token or pairing secret")}
            spellCheck={false}
            value={credential}
          />
        </div>
        {error && (
          <Alert variant="error">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="silk" disabled={pending || !credential.trim()} type="submit">
            {pending ? gt("Pairing...") : gt("Continue")}
          </Button>
          <Button size="sm" variant="outline" render={<Link to="/" replace />}>
            <T>Cancel</T>
          </Button>
        </div>
      </form>
    </StandalonePage>
  );
}
