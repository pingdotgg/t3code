import {
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
  type ForkUpdaterState,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { msg, part, plural } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";

export const FORK_REBUILD_ROW_ID = "fork:rebuild";
export const FORK_UPSTREAM_ROW_ID = "fork:upstream";

export type ForkUpdateMenuRowKind = "fork-rebuild" | "fork-upstream" | "server" | "provider";

export interface ForkUpdateMenuRow {
  readonly id: string;
  readonly kind: ForkUpdateMenuRowKind;
  readonly environmentId: EnvironmentId | null;
  readonly instanceId?: ProviderInstanceId;
  readonly label: string;
  readonly detail: string | null;
  readonly indented: boolean;
}

export interface ForkUpdateMenuMachine {
  readonly environmentId: EnvironmentId | null;
  readonly label: string;
  readonly icon: "laptop" | "server";
  readonly t3Rows: ReadonlyArray<ForkUpdateMenuRow>;
  readonly providerRows: ReadonlyArray<ForkUpdateMenuRow>;
}

export interface ForkUpdateMenuMachineInput {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly hostedByThisApp: boolean;
  readonly serverVersion?: string | null;
}

export interface ForkUpdateMenuServerInput {
  readonly environmentId: EnvironmentId;
  readonly targetVersion?: string | null;
}

export interface ForkUpdateMenuProviderInput {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly versionAdvisory: {
    readonly currentVersion: string | null;
    readonly latestVersion: string | null;
  };
}

export interface ForkUpdateMenuProviderMachineInput {
  readonly environmentId: EnvironmentId;
  readonly candidates: ReadonlyArray<ForkUpdateMenuProviderInput>;
}

export interface BuildForkUpdateMenuInput {
  readonly fork: Pick<ForkUpdaterState, "phase" | "aheadCount" | "upstreamCount">;
  readonly machines: ReadonlyArray<ForkUpdateMenuMachineInput>;
  readonly localEnvironmentId: EnvironmentId | null;
  readonly servers: ReadonlyArray<ForkUpdateMenuServerInput>;
  readonly providerMachines: ReadonlyArray<ForkUpdateMenuProviderMachineInput>;
}

function commitCountLabel(count: number, resolve: MessageResolver): string {
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} commit`,
        other: part`${{ count }} commits`,
      },
    )}`,
  );
}

function versionDetail(current: string | null | undefined, target: string | null | undefined) {
  return current != null && target != null ? `${current} → ${target}` : null;
}

/** Rows are grouped by the machine they change; the machine this app runs on always comes first. */
export function buildForkUpdateMenu(
  input: BuildForkUpdateMenuInput,
  resolve: MessageResolver = m,
): ReadonlyArray<ForkUpdateMenuMachine> {
  const localMachine =
    input.machines.find((machine) => machine.hostedByThisApp) ??
    input.machines.find((machine) => machine.environmentId === input.localEnvironmentId);
  const orderedMachines = localMachine
    ? [localMachine, ...input.machines.filter((machine) => machine !== localMachine)]
    : input.machines;
  const forkReady = input.fork.phase === "ready";
  const needsFallbackLocalMachine = forkReady && localMachine === undefined;
  const result: ForkUpdateMenuMachine[] = [];

  const rowsForMachine = (
    machine: ForkUpdateMenuMachineInput | null,
  ): Pick<ForkUpdateMenuMachine, "t3Rows" | "providerRows"> => {
    const environmentId = machine?.environmentId ?? input.localEnvironmentId;
    const t3Rows: ForkUpdateMenuRow[] = [];
    if (forkReady && machine === localMachine) {
      t3Rows.push({
        id: FORK_REBUILD_ROW_ID,
        kind: "fork-rebuild",
        environmentId,
        label: resolve(msg("Full rebuild")),
        detail: input.fork.aheadCount > 0 ? commitCountLabel(input.fork.aheadCount, resolve) : null,
        indented: false,
      });
      if (input.fork.upstreamCount > 0) {
        t3Rows.push({
          id: FORK_UPSTREAM_ROW_ID,
          kind: "fork-upstream",
          environmentId,
          label: resolve(msg("Fetch upstream")),
          detail: commitCountLabel(input.fork.upstreamCount, resolve),
          indented: true,
        });
      }
    }
    if (environmentId !== null) {
      for (const server of input.servers.filter(
        (candidate) => candidate.environmentId === environmentId,
      )) {
        t3Rows.push({
          id: `server:${server.environmentId}`,
          kind: "server",
          environmentId: server.environmentId,
          label: resolve(msg("Server")),
          detail: versionDetail(machine?.serverVersion, server.targetVersion),
          indented: false,
        });
      }
    }
    const providerRows = (
      environmentId === null
        ? []
        : input.providerMachines.find((machine) => machine.environmentId === environmentId)
            ?.candidates || []
    ).map((candidate) => ({
      id: `provider:${environmentId}:${candidate.instanceId}`,
      kind: "provider" as const,
      environmentId,
      instanceId: candidate.instanceId,
      label: PROVIDER_DISPLAY_NAMES[candidate.driver] ?? candidate.driver,
      detail: versionDetail(
        candidate.versionAdvisory.currentVersion,
        candidate.versionAdvisory.latestVersion,
      ),
      indented: false,
    }));
    return { t3Rows, providerRows };
  };

  for (const machine of orderedMachines) {
    const rows = rowsForMachine(machine);
    if (rows.t3Rows.length === 0 && rows.providerRows.length === 0) continue;
    result.push({
      environmentId: machine.environmentId,
      label: machine.label,
      icon:
        machine.hostedByThisApp || machine.environmentId === input.localEnvironmentId
          ? "laptop"
          : "server",
      ...rows,
    });
  }

  if (needsFallbackLocalMachine) {
    const rows = rowsForMachine(null);
    result.unshift({
      environmentId: input.localEnvironmentId,
      label: resolve(msg("This app")),
      icon: "laptop",
      ...rows,
    });
  }

  return result;
}

export function initialSelection(menu: ReadonlyArray<ForkUpdateMenuMachine>): ReadonlySet<string> {
  return new Set(
    menu.flatMap((machine) => [...machine.t3Rows, ...machine.providerRows].map((row) => row.id)),
  );
}

export function isForkUpdateRowDisabled(selection: ReadonlySet<string>, id: string): boolean {
  return id === FORK_UPSTREAM_ROW_ID && !selection.has(FORK_REBUILD_ROW_ID);
}

export function toggle(selection: ReadonlySet<string>, id: string): ReadonlySet<string> {
  if (isForkUpdateRowDisabled(selection, id)) return new Set(selection);
  const next = new Set(selection);
  if (next.has(id)) {
    next.delete(id);
    if (id === FORK_REBUILD_ROW_ID) next.delete(FORK_UPSTREAM_ROW_ID);
  } else {
    next.add(id);
  }
  return next;
}

function providerCountLabel(count: number, resolve: MessageResolver): string {
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} provider`,
        other: part`${{ count }} providers`,
      },
    )}`,
  );
}

function serverCountLabel(count: number, resolve: MessageResolver): string {
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} server`,
        other: part`${{ count }} servers`,
      },
    )}`,
  );
}

function otherTargetsLabel(
  providerCount: number,
  serverCount: number,
  resolve: MessageResolver,
): string {
  if (providerCount > 0 && serverCount > 0) {
    return resolve(
      msg`${{ servers: serverCountLabel(serverCount, resolve) }} and ${{ providers: providerCountLabel(providerCount, resolve) }}`,
    );
  }
  if (serverCount > 0) return serverCountLabel(serverCount, resolve);
  return providerCountLabel(providerCount, resolve);
}

export function tooltipLabel(
  input: {
    readonly fork: Pick<ForkUpdaterState, "phase" | "aheadCount" | "upstreamCount"> | null;
    readonly providerCount: number;
    readonly serverCount: number;
    readonly otherSummary: string;
  },
  resolve: MessageResolver = m,
): string {
  const forkReady = input.fork?.phase === "ready";
  const otherCount = input.providerCount + input.serverCount;
  if (!forkReady) return input.otherSummary;
  const forkCount = (input.fork?.aheadCount ?? 0) + (input.fork?.upstreamCount ?? 0);
  const forkLabel =
    forkCount > 0
      ? resolve(msg`Update available: ${{ commits: commitCountLabel(forkCount, resolve) }}`)
      : resolve(msg("Update available"));
  if (otherCount === 0) return forkLabel;
  return resolve(
    msg`${{ fork: forkLabel }}, ${{ others: otherTargetsLabel(input.providerCount, input.serverCount, resolve) }}`,
  );
}
