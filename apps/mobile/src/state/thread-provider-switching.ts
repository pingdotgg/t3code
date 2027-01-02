import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadSupportsProviderHandoff } from "@t3tools/client-runtime/state/thread-workflows";

export function threadAllowsProviderSwitch(input: {
  readonly thread: EnvironmentThreadShell | null | undefined;
  readonly projection: Parameters<typeof threadSupportsProviderHandoff>[0];
}): boolean {
  return threadSupportsProviderHandoff(input.projection);
}
