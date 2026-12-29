import { createContext, use } from "react";

import type { CloudAccountMode } from "./publicConfig";

export interface CloudAccountState {
  readonly mode: CloudAccountMode;
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean;
  readonly accountId: string | null;
  /** Email address (Clerk) or display name (TruSphere), when signed in. */
  readonly displayLabel: string | null;
}

const DEFAULT_CLOUD_ACCOUNT: CloudAccountState = {
  mode: "none",
  isLoaded: true,
  isSignedIn: false,
  accountId: null,
  displayLabel: null,
};

export const CloudAccountContext = createContext<CloudAccountState>(DEFAULT_CLOUD_ACCOUNT);

export function useCloudAccount(): CloudAccountState {
  return use(CloudAccountContext);
}
