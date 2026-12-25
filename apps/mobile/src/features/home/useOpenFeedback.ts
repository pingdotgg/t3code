import { useAtomValue } from "@effect/atom-react";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { rootNavigationRef } from "../../lib/rootNavigation";

// Apart from the sheet: the navigation bars import this, and the sheet's composer imports them.
/** Opens feedback from the workspace tab bars, or undefined while no S3 Connect account is signed in. */
export function useOpenFeedback() {
  const signedIn = useAtomValue(managedRelaySessionAtom) !== null;
  return signedIn ? () => rootNavigationRef.navigate("Feedback") : undefined;
}
