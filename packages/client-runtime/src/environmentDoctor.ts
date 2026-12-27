// Inspired by stablyai/orca (https://github.com/stablyai/orca), MIT License.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DoctorCheckCategory,
  type DoctorCheckResult,
  type DoctorCheckStatus,
  type DoctorReport,
  type DoctorApplyFixInput,
} from "@t3tools/contracts/environmentDoctor";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, type M } from "gt-i18n";
import { atomCommandFailureMessage, runAtomCommand } from "./state/runtime.ts";
import type { createServerEnvironmentAtoms } from "./state/server.ts";

export const doctorFilters = ["all", ...DoctorCheckCategory.literals] as const;
export type DoctorFilter = (typeof doctorFilters)[number];
export const doctorLabels = {
  all: msg("All"),
  agents: msg("Agents"),
  vcs: msg("Version control"),
  network: msg("Network"),
  mobile: msg("Mobile"),
  runtime: msg("Runtime"),
};
export const doctorStatus = {
  ok: msg("Passed"),
  warning: msg("Warning"),
  error: msg("Error"),
  skipped: msg("Skipped"),
};
const priority: Record<DoctorCheckStatus, number> = { error: 0, warning: 1, ok: 2, skipped: 3 };
export function groupDoctorChecks(checks: readonly DoctorCheckResult[], filter: DoctorFilter) {
  return DoctorCheckCategory.literals.flatMap((category) => {
    if (filter !== "all" && filter !== category) return [];
    const rows = checks
      .filter((row) => row.category === category)
      .sort((a, b) => priority[a.status] - priority[b.status]);
    return rows.length ? [{ category, rows }] : [];
  });
}
export function doctorSummary({ summary }: DoctorReport, m: M) {
  const { ok, warning, error } = summary;
  const total = ok + warning + error;
  const score = total ? Math.round((100 * ok) / total) : null;
  const badges = (["error", "warning", "ok", "skipped"] as const).map((status) => ({
    status,
    count: summary[status],
    label: m(
      status === "error" && error !== 1
        ? msg("Errors")
        : status === "warning" && warning !== 1
          ? msg("Warnings")
          : doctorStatus[status],
    ),
  }));
  const counts = badges.map((b) => b.count + " " + b.label).join(" · ");
  return { score, badges, counts };
}
export function doctorCheckTitle(check: DoctorCheckResult) {
  return check.version ? check.title + " · " + check.version : check.title;
}
interface State {
  report: DoctorReport | null;
  busy: boolean;
  error: string | null;
}
export function createEnvironmentDoctor(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  server: Pick<ReturnType<typeof createServerEnvironmentAtoms>, "runDoctor" | "applyDoctorFix">,
) {
  let state: State = { report: null, busy: false, error: null };
  const listeners = new Set<() => void>();
  function update(patch: Partial<State>) {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  }
  let current: AbortController | undefined;
  async function run(m: M, fix?: DoctorApplyFixInput) {
    if (state.busy || !registry.get(server.runDoctor.permissionAtom(environmentId))) return;
    if (fix && !registry.get(server.applyDoctorFix.permissionAtom(environmentId))) return;
    const controller = new AbortController();
    current = controller;
    const options = { signal: controller.signal, reportFailure: false };
    update({ busy: true, error: null });
    if (fix) {
      const applied = await runAtomCommand(
        registry,
        server.applyDoctorFix,
        { environmentId, input: fix },
        options,
      );
      if (controller.signal.aborted) return;
      if (applied._tag === "Failure") {
        update({ busy: false, error: atomCommandFailureMessage(applied, m) });
        return;
      }
    }
    const result = await runAtomCommand(
      registry,
      server.runDoctor,
      { environmentId, input: {} },
      options,
    );
    if (controller.signal.aborted) return;
    update(
      result._tag === "Success"
        ? { report: result.value, busy: false }
        : { report: null, error: atomCommandFailureMessage(result, m), busy: false },
    );
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          current?.abort();
          if (state.busy) update({ busy: false });
        }
      };
    },
    getSnapshot: () => state,
    run,
  };
}
