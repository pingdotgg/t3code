import { useGT } from "gt-react";

import { useCabriCodeAuth } from "../../cloud/cabricodeAuth";
import { toastManager } from "../ui/toast";
import { retryClerkLoad } from "./clerkLoadFailure";

export function useT3ConnectAuthPrompt() {
  const { status, openSignIn } = useCabriCodeAuth();
  const gt = useGT();
  const openAuthPrompt = () => {
    if (status === "error") {
      retryClerkLoad();
      return;
    }
    openSignIn().catch(() => {
      toastManager.add({
        type: "error",
        title: gt`Could not open the sign-in page`,
        description: gt`Try again.`,
      });
    });
  };
  return { openAuthPrompt };
}
