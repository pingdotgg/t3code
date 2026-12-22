import { useEnvironments } from "./environments";

/** Connected computers that can show their Wrapped. Older servers cannot. */
export function useWrappedEnvironments() {
  return useEnvironments().environments.filter(
    (environment) => environment.serverConfig?.environment.capabilities.wrapped === true,
  );
}
