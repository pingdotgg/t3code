import type { ReactNode } from "react";

import { deactivateCloudRelayAccount } from "./cloudAccountService";

deactivateCloudRelayAccount();

export function CloudAuthProvider(props: { readonly children: ReactNode }) {
  return props.children;
}
