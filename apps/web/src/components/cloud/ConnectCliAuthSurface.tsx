import { readConnectAuthorizeRequest } from "@t3tools/shared/connectAuth";
import { msg, T, useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useAuth } from "../../cloud/cabricodeAuth";
import { buildConnectCliAuthorizeUrl } from "../../cloud/connectCliAuth";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";
import { retryClerkLoad, useClerkLoadFailed } from "../clerk/clerkLoadFailure";
import { useT3ConnectAuthPrompt } from "../clerk/useT3ConnectAuthPrompt";
import { Button } from "../ui/button";

const invalidLinkMessage = {
  context: msg("Authorization request"),
  title: msg("This connect link is incomplete"),
  description: msg(
    "The link is missing its authorization request. Re-run `cabricode connect` in your terminal and open the freshly printed URL.",
  ),
} as const;

export function ConnectCliAuthorizeSurface() {
  const [request] = useState(() => readConnectAuthorizeRequest(new URL(window.location.href)));
  const gt = useGT();
  const m = useMessages();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  const { isLoaded, isSignedIn } = useAuth();
  const loadFailed = useClerkLoadFailed();
  const signInOpened = useRef(false);
  const redirecting = useRef(false);

  const openSignInOnLoad = useEffectEvent(openAuthPrompt);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leaves for the sign-in page or the authorize URL once the session has loaded
  useEffect(() => {
    if (!request || !isLoaded || redirecting.current) {
      return;
    }
    if (!isSignedIn) {
      if (!signInOpened.current) {
        signInOpened.current = true;
        openSignInOnLoad();
      }
      return;
    }
    const authorizeUrl = buildConnectCliAuthorizeUrl(request);
    if (!authorizeUrl) {
      return;
    }
    redirecting.current = true;
    window.location.assign(authorizeUrl);
  }, [isLoaded, isSignedIn, request]);

  if (!request) {
    return (
      <StandalonePage>
        <StandalonePageHeader
          context={m(invalidLinkMessage.context)}
          title={m(invalidLinkMessage.title)}
          description={m(invalidLinkMessage.description)}
        />
      </StandalonePage>
    );
  }

  return (
    <StandalonePage>
      <StandalonePageHeader
        context={gt`Browser authorization`}
        title={gt`Connecting your terminal`}
        description={
          isSignedIn
            ? gt`Redirecting to authorize CabriCode Cloud for your CLI…`
            : gt`Sign in to continue authorizing CabriCode Cloud for your CLI.`
        }
      />
      {loadFailed ? (
        <div className="mt-6">
          <Button type="button" onClick={retryClerkLoad}>
            <T>Retry sign-in</T>
          </Button>
        </div>
      ) : isLoaded && !isSignedIn ? (
        <div className="mt-6">
          <Button type="button" onClick={openAuthPrompt}>
            <T>Sign in</T>
          </Button>
        </div>
      ) : null}
    </StandalonePage>
  );
}
