import { T, useGT, Var } from "gt-react";
import { useEffect, useState } from "react";

import {
  CabriCodeAuthRequestError,
  loadCabriCodeAuthClient,
  useCabriCodeAuth,
} from "../../cloud/cabricodeAuth";
import { Button } from "../ui/button";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";
import { AuthError, useAuthSubmit } from "./CloudAuthForm";

async function readClientName(clientId: string): Promise<string | null> {
  const client = await loadCabriCodeAuthClient();
  const { data } = await client.$fetch<{ client_name?: string }>("/oauth2/public-client", {
    query: { client_id: clientId },
  });
  return data?.client_name ?? null;
}

async function decide(accept: boolean): Promise<void> {
  const client = await loadCabriCodeAuthClient();
  // The query is signed by the cloud, so it goes back exactly as it came. The client itself follows
  // the redirect in the answer; going there twice would miss the terminal's one-shot listener.
  const { error } = await client.$fetch("/oauth2/consent", {
    method: "POST",
    body: { accept, oauth_query: window.location.search.slice(1) },
  });
  if (error) throw CabriCodeAuthRequestError.from(error);
}

/** Where the cloud's OAuth server sends the browser to approve a client, such as `t3 connect`. */
export function OAuthConsentSurface() {
  const gt = useGT();
  const { user } = useCabriCodeAuth();
  const [clientId] = useState(() => new URLSearchParams(window.location.search).get("client_id"));
  const [clientName, setClientName] = useState<string | null>(null);
  const submit = useAuthSubmit();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the name of the client this page's URL names, once
  useEffect(() => {
    if (!clientId) return;
    void readClientName(clientId).then(setClientName, () => undefined);
  }, [clientId]);

  if (!clientId) {
    return (
      <StandalonePage>
        <StandalonePageHeader
          title={gt`This sign-in link is incomplete`}
          description={gt`Close this page and start the sign-in again.`}
        />
      </StandalonePage>
    );
  }

  const client = clientName ?? clientId;
  return (
    <StandalonePage>
      <StandalonePageHeader
        title={gt`Allow ${{ client }} to use your account?`}
        description={
          user ? (
            <T>
              It will act as <Var>{user.email}</Var>. Only continue if you started this sign-in.
            </T>
          ) : (
            gt`Only continue if you started this sign-in.`
          )
        }
      />
      <div className="mt-6 space-y-4">
        <AuthError>{submit.error}</AuthError>
        <div className="flex flex-wrap gap-2">
          <Button disabled={submit.pending} onClick={() => void submit.run(() => decide(true))}>
            <T>Allow</T>
          </Button>
          <Button
            variant="outline"
            disabled={submit.pending}
            onClick={() => void submit.run(() => decide(false))}
          >
            <T>Deny</T>
          </Button>
        </div>
      </div>
    </StandalonePage>
  );
}
