import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { AppContextRecord, ComposerContextRecord } from "@t3tools/contracts/composerContext";

/** The thread's own environment and the names of the machines it links to, by environment id. */
export interface NativeAppMentionMachines {
  readonly environmentId: EnvironmentId;
  readonly linked: ReadonlyMap<EnvironmentId, string>;
}

export function mentionsNativeApp(records: ReadonlyArray<ComposerContextRecord>): boolean {
  return records.some((record) => record.kind === "app");
}

/**
 * Where a mentioned app runs and how to reach it. Without `machines`, the app is taken to be on
 * the thread's own machine.
 */
export function nativeAppProviderHint(
  record: AppContextRecord,
  machines: NativeAppMentionMachines | undefined,
): string {
  const target = JSON.stringify(record.bundleId ?? record.name);
  if (machines === undefined || record.environmentId === machines.environmentId) {
    return `A desktop app on this computer. Use the computer_* tools with app ${target}.`;
  }
  const id = JSON.stringify(record.environmentId);
  const label = machines.linked.get(record.environmentId);
  return label === undefined
    ? `A desktop app on another machine, environmentId ${id}, that this one is not linked to. Once linked, use the computer_* tools with that environmentId and app ${target}.`
    : `A desktop app on ${label.replace(/[\r\n]/gu, " ")}. Use the computer_* tools with environmentId ${id} and app ${target}.`;
}
