import { AuthDiagnosticsReadScope } from "@t3tools/contracts";

import { useEnvironments } from "./environments";
import { useEnvironmentsWithScope } from "./session";

/**
 * Computers that can show their Wrapped. Older servers cannot, nor can one that has not answered.
 * One that drops while its deck is open stays, so the deck keeps its place.
 */
export function useWrappedEnvironments() {
  const capable = useEnvironments().environments.filter(
    (environment) => environment.serverConfig?.environment.capabilities.wrapped === true,
  );
  const readable = useEnvironmentsWithScope(capable, AuthDiagnosticsReadScope);
  return capable.filter((environment) => readable.has(environment.environmentId));
}
