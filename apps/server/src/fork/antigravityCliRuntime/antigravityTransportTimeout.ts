import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";

// The Go client's transport timeout. The next protobuf field can follow with no separator.
const STREAM_IDLE_TIMEOUT =
  /\b(?:stream idle timeout \(([^)\s]+)\)|request failed: context deadline exceeded)/;

export function antigravityTransportTimeoutFailure(
  text: string,
): OrchestrationV2ProviderFailure | undefined {
  const timeout = STREAM_IDLE_TIMEOUT.exec(text);
  if (timeout === null) return undefined;
  const duration = timeout[1];
  return makeProviderFailure({
    class: "provider_error",
    message:
      duration === undefined
        ? "Antigravity timed out waiting for a response from the model."
        : `Antigravity timed out after ${duration} waiting for a response from the model.`,
    code: duration === undefined ? "DEADLINE_EXCEEDED" : "STREAM_IDLE_TIMEOUT",
    retryable: true,
  });
}
