import { MOBILE_DIAGNOSTICS_ENABLED } from "./telemetryPolicy";

let sending = false;
let changedSinceLoad = false;

export const connectionTracesEnabled = () => MOBILE_DIAGNOSTICS_ENABLED && sending;
export function setConnectionTracesEnabled(enabled: boolean): void {
  changedSinceLoad = true;
  sending = MOBILE_DIAGNOSTICS_ENABLED && enabled;
}

// Imported lazily so the persistence graph never runs ahead of the imports `index.ts` orders first.
void import("../../persistence/imperative")
  .then(({ loadPreferences }) => loadPreferences())
  .then((preferences) => {
    if (!changedSinceLoad) {
      sending = MOBILE_DIAGNOSTICS_ENABLED && preferences.connectionTracesEnabled !== false;
    }
  })
  .catch((error: unknown) => {
    console.warn("[tracing] could not read the connection traces setting", error);
  });
