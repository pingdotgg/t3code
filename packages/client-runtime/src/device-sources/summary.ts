import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DeviceToolVersions } from "@t3tools/contracts/device";
import { type M, msg, type Msg } from "gt-i18n";

import type { MatrixRow, MatrixState } from "../environmentMatrix.ts";
import { deviceToolVersionLabels } from "../state/device.ts";
import type { DeviceSourceEnvironment, DeviceSourceMember, DeviceSourceRow } from "./rows.ts";
import { availablePlatformsLabel } from "./connectionTest.ts";

/** How a source stands on one environment, for its row and its page. */
export function deviceSourceState(environment: DeviceSourceEnvironment): MatrixState {
  const { status, platforms } = environment;
  if (!environment.added) return { kind: "none" };
  if (status?.tone === "error") return { kind: "failed", text: status.label };
  if (status?.tone === "pending") return { kind: "unknown", failed: false };
  if (platforms === undefined) return { kind: "on", text: msg("Added") };
  const available = availablePlatformsLabel(platforms);
  return available === null
    ? { kind: "off", text: msg("Not available") }
    : { kind: "on", text: available };
}

export interface DeviceSourceMatrixRow extends MatrixRow {
  readonly source: DeviceSourceRow;
}

export const deviceSourceMatrixRow = (
  source: DeviceSourceRow,
  members: ReadonlyArray<DeviceSourceMember>,
): DeviceSourceMatrixRow => ({
  key: source.key,
  name: source.title,
  states: new Map<EnvironmentId, MatrixState>([
    // Only environments whose devices are on report a state.
    ...members.map((member): [EnvironmentId, MatrixState] => [
      member.environmentId,
      { kind: "off", text: msg({ context: "devices are switched off there" })`Off` },
    ]),
    ...source.environments.map((environment): [EnvironmentId, MatrixState] => [
      environment.environmentId,
      deviceSourceState(environment),
    ]),
  ]),
  added: source.holders,
  source,
});

/** The first problem of a source in a few words, naming the environment when there are several. */
export function deviceSourceNote(
  source: DeviceSourceRow,
): { readonly tone: "danger" | "warning"; readonly text: string } | null {
  const problem =
    source.environments.find(({ status }) => status?.tone === "error") ??
    source.environments.find(({ status }) => status?.tone === "warning");
  if (!problem?.status) return null;
  return {
    tone: problem.status.tone === "error" ? "danger" : "warning",
    text:
      source.environments.length > 1
        ? `${problem.label}: ${problem.status.label}`
        : problem.status.label,
  };
}

/** A switch over several environments: null when they differ. */
export const deviceSwitchValue = (values: ReadonlyArray<boolean>): boolean | null =>
  values.every((value) => value === values[0]) ? (values[0] ?? false) : null;

export interface DeviceToolSummary {
  readonly tool: keyof DeviceToolVersions;
  readonly label: string;
  /** The version in use, or a word when it is missing, unknown or different between machines. */
  readonly version: string | Msg;
  /** Every machine's versions, one line each. */
  readonly detail: string;
  /** Machines that can update it now. */
  readonly outdated: ReadonlyArray<EnvironmentId>;
}

const newest = (versions: ReadonlyArray<string>) =>
  [...versions]
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
    .at(-1);

/** The tools on every environment's own machine whose devices are on. */
export function deviceTools(
  members: ReadonlyArray<DeviceSourceMember>,
  resolve: M,
): DeviceToolSummary[] {
  const machines = members.flatMap(({ environmentId, label, settings, state }) => {
    const local = state?.hosts.find((host) => host.kind === "local");
    return settings?.enableDeviceSupport && local
      ? [{ environmentId, label, tools: local.tools, updates: state?.supportsToolUpdate === true }]
      : [];
  });
  if (machines.length === 0) return [];
  return (
    [
      ["hub", resolve(msg("Device hub"))],
      ["agent", "agent-device"],
    ] as const
  ).map(([tool, label], index) => {
    const versions = machines.map(({ tools }) => {
      const found = tools?.[tool];
      if (!found) return null;
      const { runningVersion, installedVersions, requiredVersion } = found;
      return (
        runningVersion ??
        (installedVersions.includes(requiredVersion)
          ? requiredVersion
          : (newest(installedVersions) ?? ""))
      );
    });
    const [first] = versions;
    return {
      tool,
      label,
      version: versions.some((version) => version !== first)
        ? msg("Mixed")
        : first == null
          ? msg({ context: "a tool's version" })`Unknown`
          : first === ""
            ? msg("Not installed")
            : `v${first}`,
      detail: machines
        .map((machine) => {
          const line = deviceToolVersionLabels(machine.tools, resolve);
          const text = line[index] ?? line[0]!;
          return machines.length > 1 ? `${machine.label}\n${text}` : text;
        })
        .join("\n\n"),
      outdated: machines.flatMap(({ environmentId, tools, updates }) => {
        const found = tools?.[tool];
        return updates && found && !found.installedVersions.includes(found.requiredVersion)
          ? [environmentId]
          : [];
      }),
    };
  });
}
