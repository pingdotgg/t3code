import { makeConsent } from "@t3tools/shared/relayTracing";

// Off until the saved telemetry level loads. `mobileTelemetry.ts` sets it from then on.
let sending = false;

export const isClientTelemetryEnabled = () => sending;

/** Traces queued before an opt-out are dropped, also when sending is turned on again. */
export const connectionTracesConsent = makeConsent(isClientTelemetryEnabled);

export function setClientTelemetryEnabled(enabled: boolean): void {
  sending = enabled;
  connectionTracesConsent.update();
}
