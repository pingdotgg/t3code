// Stands in for @clerk/expo (fork/mobile/metro.cjs): there is no account service. Upstream renders none of what needs one
// without a publishable key and a relay address, and neither is ever set; anything that still asks is told "signed out".

export const tokenCache = undefined;
export const resourceCache = undefined;
export const getClerkInstance = (): never => {
  throw new Error("There is no account service in this build.");
};
export function ClerkProvider(props: { readonly children?: unknown }) {
  return props.children;
}
const signedOut = {
  isLoaded: true,
  isSignedIn: false,
  userId: null,
  sessionId: null,
  getToken: async () => null,
  signOut: async () => {},
};
export const useAuth = () => signedOut;
export const useUser = () => ({ isLoaded: true, isSignedIn: false, user: null });
export const useClerk = () => ({ signOut: async () => {}, user: null, session: null });
export const AuthView = () => null;
export const UserProfileView = () => null;
