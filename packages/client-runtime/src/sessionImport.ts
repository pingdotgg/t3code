// Inspired by stablyai/orca (MIT) https://github.com/stablyai/orca
import type {
  ExternalCliProvider,
  ExternalCliSessionSummary,
  SessionImportListResult,
} from "@t3tools/contracts/sessionImport";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { msg, type M } from "gt-i18n";

export const providerNames = {
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  project: msg("Project"),
};
export const providers = ["all", "claude", "codex", "opencode"] as const;
export type SessionFilter = ExternalCliProvider | "all";
export function sessionGroups(
  rows: readonly ExternalCliSessionSummary[],
  filter: SessionFilter,
  search: string,
) {
  const needle = search.toLowerCase().trim();
  return providers.flatMap((provider) => {
    if (provider === "all" || (filter !== "all" && provider !== filter)) return [];
    const sessions = rows.filter(
      (s) =>
        s.provider === provider &&
        [s.title, s.previewText, s.cwd, s.projectName, s.model, s.sessionId]
          .join(" ")
          .toLowerCase()
          .includes(needle),
    );
    return sessions.length ? [{ provider, sessions }] : [];
  });
}
export function sessionDetail(s: ExternalCliSessionSummary, m: M) {
  const count = s.messageCount.toLocaleString() + (s.truncated ? "+" : "");
  return [
    m(msg`${{ count }} messages`),
    s.model,
    new Intl.DateTimeFormat().format(Date.parse(s.updatedAt)),
  ]
    .filter(Boolean)
    .join(" · ");
}
export function destination(
  projects: typeof SessionImportListResult.Type.projects,
  session: ExternalCliSessionSummary,
  selected: ProjectId | null,
) {
  return projects.find((p) =>
    selected
      ? p.id === selected
      : normalizeProjectPathForComparison(p.workspaceRoot) ===
        normalizeProjectPathForComparison(session.cwd),
  );
}
