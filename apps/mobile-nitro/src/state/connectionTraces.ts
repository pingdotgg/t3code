// Start off until the saved preference loads, mirroring apps/mobile/src/features/observability/diagnosticsSetting.ts.
let sending = false;
let changedSinceLoad = false;

export function connectionTracesEnabled(): boolean {
  return sending;
}

export function applyLoadedConnectionTraces(enabled: boolean): void {
  if (!changedSinceLoad) sending = enabled;
}

export function setConnectionTracesEnabled(enabled: boolean): void {
  changedSinceLoad = true;
  sending = enabled;
}
