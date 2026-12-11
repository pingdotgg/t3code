import { isElectron } from "../../env";
import { resolveClerkSignInProps } from "./authRedirect";
import { useClerkInstance } from "./clerkBridge";
import { retryClerkLoad } from "./clerkLoadFailure";

export function useT3ConnectAuthPrompt() {
  const clerk = useClerkInstance();
  const openAuthPrompt = () => {
    if (!clerk) return;
    if (clerk.status === "error") {
      retryClerkLoad();
      return;
    }
    clerk.openSignIn(resolveClerkSignInProps(window.location.href, isElectron));
  };
  return { openAuthPrompt };
}
