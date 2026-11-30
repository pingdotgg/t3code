import { useCloudAuth } from "../../cloud/openConnectAuth";

export function useT3ConnectAuthPrompt() {
  const { status, openSignIn, retryLoad } = useCloudAuth();
  const openAuthPrompt = () => {
    if (status === "error") {
      retryLoad();
      return;
    }
    openSignIn();
  };
  return { openAuthPrompt };
}
