import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { msg } from "gt-react";

import { setActiveCompanyKey, useActiveCompanyKey } from "~/companyWorkspace";
import { useWriteCompanyBrain } from "~/components/companyHub/useWriteCompanyBrain";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { m } from "~/t4/messages";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { waitForProject } from "~/state/entities";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { getClientSettings } from "./useSettings";

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : m(msg("An error occurred."));
}

export function useCompanyActions() {
  const createNew = useAtomCommand(projectEnvironment.createNew, { reportFailure: false });
  const updateProject = useOrchestrationCommand(projectEnvironment.update, {
    reportFailure: false,
  });
  const writeCompanyBrain = useWriteCompanyBrain();
  const navigate = useNavigate();
  const activeCompanyKey = useActiveCompanyKey();

  const updateMember = async (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    patch: {
      readonly isCompany?: boolean;
      readonly companyProjectId?: ProjectId | null;
      readonly codebaseProjectId?: ProjectId | null;
    },
    failureTitle: string,
  ): Promise<boolean> => {
    const result = await updateProject({
      environmentId,
      input: { projectId, ...patch },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: failureTitle,
            description: errorMessage(squashAtomCommandFailure(result)),
          }),
        );
      }
      return false;
    }
    return true;
  };

  const createCompany = async (input: {
    readonly environmentId: EnvironmentId;
    readonly name: string;
    readonly codebaseProjectId?: ProjectId | null;
  }): Promise<string | null> => {
    const trimmed = input.name.trim();
    if (trimmed.length === 0) return null;
    const result = await createNew({
      environmentId: input.environmentId,
      input: {
        name: trimmed,
        isCompany: true,
        ...(input.codebaseProjectId ? { codebaseProjectId: input.codebaseProjectId } : {}),
      },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not create the company")),
            description: errorMessage(squashAtomCommandFailure(result)),
          }),
        );
      }
      return null;
    }
    const { projectId, workspaceRoot } = result.value;
    if (input.codebaseProjectId) {
      await updateMember(
        input.environmentId,
        input.codebaseProjectId,
        { companyProjectId: projectId },
        m(msg("Could not link codebase to company")),
      );
    }
    await writeCompanyBrain({ environmentId: input.environmentId, workspaceRoot });
    const projectRef = scopeProjectRef(input.environmentId, projectId);
    const project = await waitForProject(projectRef).catch(() => null);
    if (project === null) return null;
    const projectKey = deriveLogicalProjectKeyFromSettings(
      project,
      selectProjectGroupingSettings(getClientSettings()),
    );
    setActiveCompanyKey(projectKey);
    await navigate({
      to: "/settings/company",
      search: { project: projectKey, machine: undefined, checkout: undefined },
    });
    return projectKey;
  };

  const createProjectInCompany = async (input: {
    readonly environmentId: EnvironmentId;
    readonly companyProjectId: ProjectId;
    readonly name: string;
  }): Promise<{ readonly environmentId: EnvironmentId; readonly projectId: ProjectId } | null> => {
    const trimmed = input.name.trim();
    if (trimmed.length === 0) return null;
    const result = await createNew({
      environmentId: input.environmentId,
      input: {
        name: trimmed,
        companyProjectId: input.companyProjectId,
      },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not create the project")),
            description: errorMessage(squashAtomCommandFailure(result)),
          }),
        );
      }
      return null;
    }
    const { projectId, workspaceRoot } = result.value;
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: m(msg`Created ${{ name: trimmed }}`),
        description: workspaceRoot,
      }),
    );
    await waitForProject(scopeProjectRef(input.environmentId, projectId)).catch(() => null);
    return { environmentId: input.environmentId, projectId };
  };

  const linkCodebase = async (
    company: SidebarProjectSnapshot,
    codebase: SidebarProjectSnapshot,
  ): Promise<boolean> => {
    const companyMember = company.memberProjects[0] ?? company;
    const codebaseMember =
      codebase.memberProjects.find(
        (member) => member.environmentId === companyMember.environmentId,
      ) ?? codebase.memberProjects[0];
    if (!codebaseMember || codebaseMember.environmentId !== companyMember.environmentId) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not link codebase")),
          description: m(msg("Choose a codebase on the same machine as this company.")),
        }),
      );
      return false;
    }
    const ok = await updateMember(
      companyMember.environmentId,
      companyMember.id,
      { codebaseProjectId: codebaseMember.id },
      m(msg("Could not link codebase")),
    );
    if (!ok) return false;
    await updateMember(
      codebaseMember.environmentId,
      codebaseMember.id,
      { companyProjectId: companyMember.id },
      m(msg("Could not assign codebase to company")),
    );
    return true;
  };

  const unlinkCodebase = async (
    company: SidebarProjectSnapshot,
    currentCodebase?: SidebarProjectSnapshot | null,
  ): Promise<boolean> => {
    const companyMember = company.memberProjects[0] ?? company;
    const ok = await updateMember(
      companyMember.environmentId,
      companyMember.id,
      { codebaseProjectId: null },
      m(msg("Could not unlink codebase")),
    );
    if (!ok) return false;
    if (currentCodebase) {
      const codebaseMember = currentCodebase.memberProjects.find(
        (member) => member.environmentId === companyMember.environmentId,
      );
      if (codebaseMember && codebaseMember.companyProjectId === companyMember.id) {
        await updateMember(
          codebaseMember.environmentId,
          codebaseMember.id,
          { companyProjectId: null },
          m(msg("Could not detach codebase from company")),
        );
      }
    }
    return true;
  };

  const attachProjectToCompany = async (
    company: SidebarProjectSnapshot,
    project: SidebarProjectSnapshot,
  ): Promise<boolean> => {
    const companyMember = company.memberProjects[0] ?? company;
    const projectMember =
      project.memberProjects.find(
        (member) => member.environmentId === companyMember.environmentId,
      ) ?? project.memberProjects[0];
    if (!projectMember || projectMember.environmentId !== companyMember.environmentId) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not add project to company")),
          description: m(msg("Choose a project on the same machine as this company.")),
        }),
      );
      return false;
    }
    return updateMember(
      projectMember.environmentId,
      projectMember.id,
      { companyProjectId: companyMember.id },
      m(msg("Could not add project to company")),
    );
  };

  const detachProjectFromCompany = async (project: SidebarProjectSnapshot): Promise<boolean> => {
    for (const member of project.memberProjects) {
      if (member.companyProjectId == null) continue;
      const ok = await updateMember(
        member.environmentId,
        member.id,
        { companyProjectId: null },
        m(msg("Could not remove project from company")),
      );
      if (!ok) return false;
    }
    return true;
  };

  const promoteProjectToCompany = async (
    project: SidebarProjectSnapshot,
    options?: { readonly open?: boolean },
  ): Promise<boolean> => {
    const member = project.memberProjects[0] ?? project;
    const ok = await updateMember(
      member.environmentId,
      member.id,
      { isCompany: true, companyProjectId: null },
      m(msg("Could not convert project to a company")),
    );
    if (!ok) return false;
    setActiveCompanyKey(project.projectKey);
    if (options?.open !== false) {
      await navigate({
        to: "/settings/company",
        search: { project: project.projectKey, machine: undefined, checkout: undefined },
      });
    }
    return true;
  };

  const demoteCompanyToProject = async (company: SidebarProjectSnapshot): Promise<boolean> => {
    for (const member of company.memberProjects) {
      const ok = await updateMember(
        member.environmentId,
        member.id,
        { isCompany: false, codebaseProjectId: null },
        m(msg("Could not convert company to a project")),
      );
      if (!ok) return false;
    }
    if (activeCompanyKey === company.projectKey) {
      setActiveCompanyKey(null);
    }
    return true;
  };

  return {
    createCompany,
    createProjectInCompany,
    linkCodebase,
    unlinkCodebase,
    attachProjectToCompany,
    detachProjectFromCompany,
    promoteProjectToCompany,
    demoteCompanyToProject,
  };
}
