import * as Schema from "effect/Schema";
import { create } from "zustand";

// Sign-out clears environments, so the wizard opt-out must persist separately.
export const CONNECT_ONBOARDING_OPT_OUT_STORAGE_KEY = "t3code:connect-onboarding-opt-out:v1";

export const ConnectOnboardingOptOutSchema = Schema.Struct({
  optOutAccounts: Schema.Array(Schema.String),
});

export type ConnectOnboardingOptOutState = typeof ConnectOnboardingOptOutSchema.Type;

export const EMPTY_CONNECT_ONBOARDING_OPT_OUT_STATE: ConnectOnboardingOptOutState = {
  optOutAccounts: [],
};

// ManagedRelayAuthProvider observes Clerk sign-ins synchronously at startup and posts fresh
// account requests here so ConnectOnboardingDialog stays deferred until a user signs in.
export const useConnectOnboardingTriggerStore = create<{
  requestedAccount: string | null;
  requestOnboarding: (accountId: string) => void;
  clearOnboardingRequest: (accountId?: string) => void;
}>((set) => ({
  requestedAccount: null,
  requestOnboarding: (accountId) => set({ requestedAccount: accountId }),
  clearOnboardingRequest: (accountId) =>
    set((state) =>
      accountId === undefined || state.requestedAccount === accountId
        ? { requestedAccount: null }
        : state,
    ),
}));
