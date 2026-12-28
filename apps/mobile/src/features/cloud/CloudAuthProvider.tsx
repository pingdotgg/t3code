import { makeCabriCodeAccountSource } from "@t3tools/client-runtime/relay";
import type { ReactNode } from "react";

import { cabriCodeSessionPort } from "./cabricodeAuth";
import { cloudAccountService, deactivateCloudRelayAccount } from "./cloudAccountService";

if (cabriCodeSessionPort) {
  // Observes the session for the app's lifetime without a React subscription.
  cloudAccountService.attach(makeCabriCodeAccountSource(cabriCodeSessionPort));
} else {
  // Without cloud config no account can ever activate, so drop anything a
  // previous build with cloud enabled left registered.
  deactivateCloudRelayAccount();
}

/** Importing this starts the account service; the session itself needs no React context. */
export function CloudAuthProvider(props: { readonly children: ReactNode }) {
  return props.children;
}
