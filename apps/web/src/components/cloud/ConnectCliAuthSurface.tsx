import { readConnectAuthorizeRequest } from "@t3tools/shared/connectAuth";
import { msg, T, useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { buildConnectCliAuthorizeUrl } from "../../cloud/connectCliAuth";
import { useCloudAuth } from "../../cloud/openConnectAuth";
import { useAuthLoadFailed, useRetryAuthLoad } from "../auth/authLoadFailure";
import { Button } from "../ui/button";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";

const invalidLinkMessage = {
  context: msg("Authorization request"),
  title: msg("This connect link is incomplete"),
  description: msg(
    "The link is missing its authorization request. Re-run `t3 connect` in your terminal and open the freshly printed URL.",
  ),
} as const;

export function ConnectCliAuthorizeSurface() {
  const [request] = useState(() => readConnectAuthorizeRequest(new URL(window.location.href)));
  const gt = useGT();
  const m = useMessages();
  const { isLoaded, isSignedIn, openSignIn: openAuthSignIn } = useCloudAuth();
  const loadFailed = useAuthLoadFailed();
  const retryLoad = useRetryAuthLoad();
  const signInOpened = useRef(false);
  const redirecting = useRef(false);

  const openSignIn = () => {
    if (!request) {
      return;
    }
    openAuthSignIn();
  };
  const openSignInOnLoad = useEffectEvent(openSignIn);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens OpenConnect sign-in or navigates the window to the authorize URL once auth has loaded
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
        context={gt("Browser authorization")}
        title={gt("Connecting your terminal")}
        description={
          isSignedIn
            ? gt("Redirecting to authorize OpenConnect for your CLI…")
            : gt("Sign in to continue authorizing OpenConnect for your CLI.")
        }
      />
      {loadFailed ? (
        <div className="mt-6">
          <Button type="button" onClick={retryLoad}>
            <T>Retry sign-in</T>
          </Button>
        </div>
      ) : isLoaded && !isSignedIn ? (
        <div className="mt-6">
          <Button type="button" onClick={openSignIn}>
            <T>Sign in</T>
          </Button>
        </div>
      ) : null}
    </StandalonePage>
  );
}
