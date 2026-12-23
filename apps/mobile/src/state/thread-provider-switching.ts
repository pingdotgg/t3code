import { threadSupportsProviderHandoff } from "@t3tools/client-runtime/state/thread-workflows";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";

/** A thread whose detail has not loaded stays switchable; the server decides the handoff on send. */
export function threadAllowsProviderSwitch(
  projection: ThreadStructure | null | undefined,
): boolean {
  return projection == null || threadSupportsProviderHandoff(projection);
}
