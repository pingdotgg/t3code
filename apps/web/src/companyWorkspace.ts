import { create } from "zustand";
import * as Schema from "effect/Schema";

import { readLocalStorageValue, writeLocalStorageValue } from "~/hooks/useLocalStorage";
import { resolveSidebarProjectScope, type SidebarProjectSnapshot } from "./sidebarProjectGrouping";
import { rememberLastCompany } from "./components/companyHub/lastCompany";

const ACTIVE_COMPANY_KEY = "t3code:company-workspace:active";
const ActiveCompanyKeySchema = Schema.NullOr(Schema.String);

export interface CompanyWorkspaceEntry {
  readonly company: SidebarProjectSnapshot;
  readonly codebase: SidebarProjectSnapshot | null;
  readonly projects: readonly SidebarProjectSnapshot[];
  /** Every project group in this company: the company itself, its codebase, and its child projects. */
  readonly allGroups: readonly SidebarProjectSnapshot[];
  readonly allProjectKeys: ReadonlySet<string>;
  readonly allMemberKeys: ReadonlySet<string>;
}

export interface CompanyHierarchy {
  readonly companies: readonly CompanyWorkspaceEntry[];
  readonly standaloneProjects: readonly SidebarProjectSnapshot[];
  readonly byCompanyKey: ReadonlyMap<string, CompanyWorkspaceEntry>;
  readonly ownerByProjectKey: ReadonlyMap<string, CompanyWorkspaceEntry>;
}

export function isCompanyGroup(group: SidebarProjectSnapshot): boolean {
  return (
    group.isCompany === true || group.memberProjects.some((member) => member.isCompany === true)
  );
}

export interface ProjectCompanyContext<TProject> {
  readonly company: TProject;
  readonly role: "general" | "codebase" | "project";
}

export function resolveProjectCompanyContext<
  TProject extends {
    readonly environmentId: string;
    readonly id: string;
    readonly isCompany?: boolean | undefined;
    readonly companyProjectId?: string | null | undefined;
    readonly codebaseProjectId?: string | null | undefined;
  },
>(
  project: TProject | null | undefined,
  projects: ReadonlyArray<TProject>,
): ProjectCompanyContext<TProject> | null {
  if (!project) return null;
  if (project.isCompany === true) {
    return { company: project, role: "general" };
  }
  const company = projects.find(
    (candidate) =>
      candidate.environmentId === project.environmentId &&
      candidate.isCompany === true &&
      (candidate.id === project.companyProjectId || candidate.codebaseProjectId === project.id),
  );
  if (!company) return null;
  return {
    company,
    role: company.codebaseProjectId === project.id ? "codebase" : "project",
  };
}

function memberKeyOf(environmentId: string, projectId: string): string {
  return `${environmentId}:${projectId}`;
}

export function resolveCompanyHierarchy(
  groups: ReadonlyArray<SidebarProjectSnapshot>,
): CompanyHierarchy {
  const companyGroups = groups.filter(
    (group) => !group.archived && !group.isScratch && isCompanyGroup(group),
  );

  // Map every physical (environmentId:projectId) to its logical SidebarProjectSnapshot.
  const groupByMemberKey = new Map<string, SidebarProjectSnapshot>();
  for (const group of groups) {
    if (group.archived || group.isScratch) continue;
    for (const member of group.memberProjects) {
      groupByMemberKey.set(memberKeyOf(member.environmentId, member.id), group);
    }
  }

  // Track which groups belong to a company so standaloneProjects only includes unassigned ones.
  const claimedProjectKeys = new Set<string>();
  const companyMemberKeysByCompany = new Map<string, ReadonlySet<string>>();
  for (const company of companyGroups) {
    claimedProjectKeys.add(company.projectKey);
    companyMemberKeysByCompany.set(
      company.projectKey,
      new Set(company.memberProjects.map((member) => memberKeyOf(member.environmentId, member.id))),
    );
  }

  const companies: CompanyWorkspaceEntry[] = [];
  const byCompanyKey = new Map<string, CompanyWorkspaceEntry>();
  const ownerByProjectKey = new Map<string, CompanyWorkspaceEntry>();

  for (const company of companyGroups) {
    let codebase: SidebarProjectSnapshot | null = null;
    for (const member of company.memberProjects) {
      if (member.codebaseProjectId == null) continue;
      const candidate = groupByMemberKey.get(
        memberKeyOf(member.environmentId, member.codebaseProjectId),
      );
      if (candidate && candidate.projectKey !== company.projectKey) {
        codebase = candidate;
        break;
      }
    }

    const companyMemberKeys = companyMemberKeysByCompany.get(company.projectKey)!;
    const childProjects: SidebarProjectSnapshot[] = [];
    const seenChildKeys = new Set<string>();
    for (const group of groups) {
      if (
        group.archived ||
        group.isScratch ||
        group.projectKey === company.projectKey ||
        (codebase !== null && group.projectKey === codebase.projectKey) ||
        seenChildKeys.has(group.projectKey)
      ) {
        continue;
      }
      const belongsToCompany = group.memberProjects.some(
        (member) =>
          member.companyProjectId != null &&
          companyMemberKeys.has(memberKeyOf(member.environmentId, member.companyProjectId)),
      );
      if (belongsToCompany) {
        seenChildKeys.add(group.projectKey);
        childProjects.push(group);
      }
    }

    const allGroups: SidebarProjectSnapshot[] = [
      company,
      ...(codebase ? [codebase] : []),
      ...childProjects,
    ];
    const allProjectKeys = new Set(allGroups.map((group) => group.projectKey));
    const allMemberKeys = new Set<string>();
    for (const group of allGroups) {
      claimedProjectKeys.add(group.projectKey);
      for (const member of group.memberProjects) {
        allMemberKeys.add(memberKeyOf(member.environmentId, member.id));
      }
    }

    const entry: CompanyWorkspaceEntry = {
      company,
      codebase,
      projects: childProjects,
      allGroups,
      allProjectKeys,
      allMemberKeys,
    };
    companies.push(entry);
    byCompanyKey.set(company.projectKey, entry);
    for (const key of allProjectKeys) {
      ownerByProjectKey.set(key, entry);
    }
  }

  const standaloneProjects = groups.filter(
    (group) => !group.archived && !group.isScratch && !claimedProjectKeys.has(group.projectKey),
  );

  return {
    companies,
    standaloneProjects,
    byCompanyKey,
    ownerByProjectKey,
  };
}

interface CompanyWorkspaceStoreState {
  activeCompanyKey: string | null;
  setActiveCompanyKey: (key: string | null) => void;
}

const useCompanyWorkspaceStore = create<CompanyWorkspaceStoreState>((set) => ({
  activeCompanyKey: readLocalStorageValue(ACTIVE_COMPANY_KEY, null, ActiveCompanyKeySchema),
  setActiveCompanyKey: (key) => {
    writeLocalStorageValue(ACTIVE_COMPANY_KEY, key, null, ActiveCompanyKeySchema);
    if (key !== null) {
      rememberLastCompany(key);
    }
    set({ activeCompanyKey: key });
  },
}));

/** With a company open, the sidebar lists all of its projects until some of them are picked. */
export function resolveCompanyProjectScope(
  companyGroups: ReadonlyArray<SidebarProjectSnapshot> | null,
  input: Parameters<typeof resolveSidebarProjectScope>[0],
): ReturnType<typeof resolveSidebarProjectScope> {
  const scope = resolveSidebarProjectScope(input);
  if (companyGroups === null) return scope;
  const companyKeys = new Set(companyGroups.map((group) => group.projectKey));
  const picked = scope.projectGroups.filter((group) => companyKeys.has(group.projectKey));
  const projectGroups = picked.length > 0 ? picked : [...companyGroups];
  return {
    projectScopeKeys: scope.projectScopeKeys,
    projectGroups,
    scopedProjectKeys:
      projectGroups.length === 0
        ? null
        : new Set(
            projectGroups.flatMap((group) =>
              group.memberProjectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`),
            ),
          ),
  };
}

export function useActiveCompanyKey(): string | null {
  return useCompanyWorkspaceStore((state) => state.activeCompanyKey);
}

export function setActiveCompanyKey(key: string | null): void {
  useCompanyWorkspaceStore.getState().setActiveCompanyKey(key);
}
