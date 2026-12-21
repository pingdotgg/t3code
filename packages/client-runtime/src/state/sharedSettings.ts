import type {
  CodexMcpToolApproval,
  EnvironmentId,
  ProjectId,
  ServerSettings,
  ServerSettingsPatch,
  T3ProjectFile,
  ProjectReadFileResult,
} from "@t3tools/contracts";
import { msg, type M } from "gt-i18n";
import { resolvePrTracking } from "@t3tools/shared/projectSettings";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import type { EnvironmentProject } from "./models.ts";
import type { ProjectGroup } from "./projectGrouping.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";

export function supportsSharedSettingsSync(environment: {
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: object | null;
}): boolean {
  return environment.connection.phase === "connected" && environment.serverConfig !== null;
}

export const T3_TOOLS_TITLE = msg("T3 Code tools");
export const alwaysAllowedCount = (count: number) => msg`${{ count }} always allowed`;

export function projectToolApprovals(
  targets: readonly {
    readonly environment: { readonly environmentId: EnvironmentId; readonly label: string };
    readonly projectId: ProjectId | null;
    readonly settings: ServerSettings;
  }[],
  groups: readonly ProjectGroup[],
) {
  return targets.flatMap(({ environment, projectId, settings }) =>
    settings.codexMcpToolApprovals
      .filter((approval) => projectId === null || approval.projectId === projectId)
      .map((approval) => {
        const group = groups.find(({ members }) =>
          members.some(
            ({ project }) =>
              project.environmentId === environment.environmentId &&
              project.id === approval.projectId,
          ),
        );
        const local = group?.members.filter(
          ({ project }) => project.environmentId === environment.environmentId,
        );
        const checkout =
          local && local.length > 1
            ? local.find(({ project }) => project.id === approval.projectId)?.project.workspaceRoot
            : group?.label;
        const provider =
          settings.providerInstances[approval.instanceId]?.displayName ??
          (approval.instanceId === "codex" ? "Codex" : approval.instanceId);
        return {
          approval,
          environmentId: environment.environmentId,
          detail: [checkout ?? approval.projectId, provider, environment.label].join(" · "),
        };
      }),
  );
}

// Only revoke grants the user could see, even if another device saves one during the reset.
export function revokeToolApprovalWrites(
  entries: readonly {
    readonly environmentId: EnvironmentId;
    readonly approval: CodexMcpToolApproval;
  }[],
) {
  const byEnvironment = new Map<EnvironmentId, CodexMcpToolApproval[]>();
  for (const { environmentId, approval } of entries) {
    const approvals = byEnvironment.get(environmentId) ?? [];
    approvals.push(approval);
    byEnvironment.set(environmentId, approvals);
  }
  return Array.from(byEnvironment, ([environmentId, approvals]) => ({
    environmentId,
    patch: { revokeCodexMcpToolApprovals: approvals },
  }));
}

type Rules = ServerSettings["prTracking"][string];
type Labels = NonNullable<Rules["labels"]>;

export function prTrackingTargets(
  members: readonly EnvironmentProject[],
  settingsFor: (id: EnvironmentId) => ServerSettings | undefined,
) {
  const seen = new Set<string>();
  return members.filter((member) => {
    const settings = settingsFor(member.environmentId);
    const repository = member.repositoryIdentity?.canonicalKey.toLowerCase();
    if (!settings || !repository) return false;
    if (settings.projectSettingsOverrides[member.id]?.prTracking?.[repository]) return true;
    const key = member.environmentId + ":" + repository;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function trackingFile(result: ProjectReadFileResult | null) {
  return result && result.exists !== false && !result.truncated
    ? parseT3ProjectFile(result.contents)
    : null;
}

export function prTrackingEditor(
  settings: ServerSettings,
  projectId: ProjectId,
  repository: string,
  file: T3ProjectFile | null,
) {
  const project = settings.projectSettingsOverrides[projectId];
  const local = project?.prTracking?.[repository];
  const environment = settings.prTracking[repository];
  const saved = local ?? environment;
  const effective = resolvePrTracking(settings, projectId, file, repository);
  return {
    projectOverride: local !== undefined,
    autoTrack: effective.autoTrack,
    days: saved?.followUpDays?.toString() ?? "",
    labels: saved?.labels ?? {},
    inheritedDays:
      (local ? environment?.followUpDays : undefined) ?? file?.prTracking?.followUpDays ?? 4,
    effective,
    patch(autoTrack: boolean, days: string, labels: Labels): ServerSettingsPatch | null {
      const count = Number(days);
      if (days !== "" && (!Number.isInteger(count) || count < 1 || count > 365)) return null;
      const rules = { autoTrack, ...(days === "" ? {} : { followUpDays: count }), labels };
      return local && project
        ? {
            projectSettingsOverrides: {
              [projectId]: {
                ...project,
                prTracking: { ...project.prTracking, [repository]: rules },
              },
            },
          }
        : { prTracking: { [repository]: rules } };
    },
  };
}

function trackingLabelChoices(m: M) {
  return [
    { id: "inherit", title: m(msg("Inherit")) },
    { id: "wake", title: m(msg("Bring back")) },
    { id: "status", title: m(msg("Show status")) },
    { id: "ignore", title: m(msg("Ignore")) },
  ] as const;
}

export function updateTrackingLabel(
  labels: Labels,
  name: string,
  change: { action: "inherit" | "wake" | "status" | "ignore" } | { text: string },
): Labels {
  const current = labels[name];
  const action = "action" in change ? change.action : current?.action;
  const text = "text" in change ? change.text : current?.text;
  const next = { ...labels };
  if ((!action || action === "inherit") && !text) delete next[name];
  else
    next[name] = {
      ...(action && action !== "inherit" ? { action } : {}),
      ...(text ? { text } : {}),
    };
  return next;
}

export const sharedPrTrackingPrompt =
  "Read this repo’s contribution guide, workflows, and PR labels. Set up PR tracking in t3.json under prTracking. Use followUpDays (default 4) and a labels map with action (wake, status, ignore) and optional text. Preserve existing settings, keep my preferences local and show the diff with evidence.";

export function trackingLabelRows(
  editor: ReturnType<typeof prTrackingEditor>,
  labels: Labels,
  m: M,
) {
  const choices = trackingLabelChoices(m);
  return [...new Set([...Object.keys(editor.effective.labels), ...Object.keys(labels)])]
    .sort()
    .map((name) => {
      const rule = labels[name];
      const selected = rule?.action ?? "inherit";
      return {
        name,
        selected,
        choices,
        title: choices.find(({ id }) => id === selected)!.title,
        text: rule?.text ?? "",
        description: rule?.text ?? editor.effective.labels[name]?.text,
      };
    });
}

export function addTrackingLabel(labels: Labels, value: string): Labels {
  const name = value.trim();
  if (!name || Object.hasOwn(labels, name)) return labels;
  return { ...labels, [name]: { action: "status" } };
}
