import { emptyIssueSelection, issueFixSelection } from "@t3tools/client-runtime/issue-fix";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  autoFixTarget,
  queuedAutoFixOptions,
  autoFixLaunchOptions,
  type AutoFixLaunchOptions,
  type createIssueAutoFixEnvironmentAtoms,
} from "@t3tools/client-runtime/issueAutoFix";
import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import {
  atomCommandFailureMessage,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type IssueAutoFixRule, type IssueAutoFixRun } from "@t3tools/contracts/issueAutoFix";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, type M } from "gt-i18n";

export type AutoFixCommands = ReturnType<typeof createIssueAutoFixEnvironmentAtoms>;
type Selection = ReturnType<typeof emptyIssueSelection>;

export function queueSummary(runs: readonly Pick<IssueAutoFixRun, "status">[], m: M) {
  const duplicates = runs.filter((run) => run.status === "duplicate").length;
  const failed = runs.filter((run) => run.status === "failed" || run.status === "cancelled").length;
  const queued = runs.length - duplicates - failed;
  return m(
    msg`Queued or active: ${{ queued }} · Duplicates: ${{ duplicates }} · Failed or cancelled: ${{ failed }}`,
  );
}

type SelectionOptions = AutoFixLaunchOptions & { rule: IssueAutoFixRule | null };

export function selectionOptions(rule: IssueAutoFixRule | null): SelectionOptions {
  return { rule, ...autoFixLaunchOptions(rule ?? undefined) };
}

export function autoFixBatches<
  T extends Pick<
    EnvironmentIssueEntry,
    "environmentId" | "projectId" | "tracker" | "host" | "scope" | "key"
  >,
>(entries: readonly T[], { rule, ...launch }: SelectionOptions) {
  // The server accepts either a rule ID or inline options. Snapshot the preset for one-off overrides.
  const options = rule
    ? {
        allowedEnvironmentIds: rule.allowedEnvironmentIds,
        matcher: rule.matcher,
        dedupe: rule.dedupe,
        ...launch,
      }
    : launch;
  const groups = new Map<string, T[]>();
  for (const entry of entries) {
    const { environmentId, projectId, tracker, host, scope } = entry;
    const id = JSON.stringify([environmentId, projectId, tracker, host, scope]);
    const group = groups.get(id);
    if (group) group.push(entry);
    else groups.set(id, [entry]);
  }
  const batches = [];
  for (const group of groups.values()) {
    const { environmentId, projectId, scope } = group[0]!;
    for (let i = 0; i < group.length; i += 100) {
      const issues = group.slice(i, i + 100);
      batches.push({
        issues,
        target: {
          environmentId,
          input: {
            projectId,
            options: queuedAutoFixOptions(options, scope),
            issueKeys: issues.map((issue) => issue.key),
          },
        },
      });
    }
  }
  return batches;
}

export function autoFixSelection({
  entries,
  projects = [],
  writable,
  selection,
  setSelection,
  registry,
  enqueue,
  m,
  checked,
  supported,
}: {
  entries: readonly EnvironmentIssueEntry[];
  projects?: readonly EnvironmentProject[];
  writable: ReadonlySet<EnvironmentId>;
  selection: Selection;
  setSelection: (selection: Selection) => void;
  registry: AtomRegistry.AtomRegistry;
  enqueue: Pick<AutoFixCommands["enqueueIssues"], "label" | "run" | "permissionAtom">;
  m: M;
  checked: (entry: EnvironmentIssueEntry) => boolean;
  supported: (id: EnvironmentId) => boolean;
}) {
  if (selection.pending || !selection.ids.size) return null;
  const selected = entries.filter((entry) => writable.has(entry.environmentId) && checked(entry));
  if (!selected.length || selected.some((entry) => entry.state.category !== "open")) return null;
  for (const id of new Set(selected.map((entry) => entry.environmentId))) {
    if (!supported(id) || !registry.get(enqueue.permissionAtom(id))) return null;
  }
  const { environmentId, projectId, scope } = selected[0]!;
  const project = selected.every(
    (issue) => issue.environmentId === environmentId && issue.projectId === projectId,
  )
    ? {
        environmentId,
        projectId,
        scope: selected.every((issue) => issue.scope === scope) ? scope : null,
      }
    : null;
  const available = [...writable].filter(
    (id) => supported(id) && registry.get(enqueue.permissionAtom(id)),
  );
  const destination = (
    source: Pick<EnvironmentIssueEntry, "environmentId" | "projectId">,
    launch: AutoFixLaunchOptions,
  ) => autoFixTarget(source, launch, projects, available);
  const start = async (options: SelectionOptions) => {
    setSelection({ ...selection, pending: true });
    const runs: IssueAutoFixRun[] = [];
    const errors: string[] = [];
    const retry: EnvironmentIssueEntry[] = [];
    for (const { issues, target } of autoFixBatches(selected, options)) {
      const chosen = destination(issues[0]!, options);
      if (!chosen) {
        errors.push(
          m(
            msg`No matching project on an available device for ${{ projectTitle: issues[0]!.projectTitle }}.`,
          ),
        );
        retry.push(...issues);
        continue;
      }
      const result = await runAtomCommand(
        registry,
        enqueue,
        {
          environmentId: chosen.environmentId,
          input: { ...target.input, projectId: chosen.projectId },
        },
        { reportFailure: false },
      );
      if (result._tag === "Success") runs.push(...result.value.runs);
      else {
        errors.push(issues[0]!.projectTitle + " · " + atomCommandFailureMessage(result, m));
        if (!isAtomCommandOutcomeUnknown(result)) retry.push(...issues);
        else
          errors.push(
            m(msg("Check recent runs before retrying. The server did not confirm the request.")),
          );
      }
    }
    issueFixSelection(retry, writable, emptyIssueSelection(), setSelection).selectAll();
    return [queueSummary(runs, m), ...errors].join("\n");
  };
  return {
    count: selected.length,
    project,
    start,
    first: { environmentId, projectId },
    target: (options: AutoFixLaunchOptions) => destination(selected[0]!, options),
  };
}
