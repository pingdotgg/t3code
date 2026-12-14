/** The few Linear GraphQL calls the tasks panel makes, signed with the device's OAuth token. */
import * as Schema from "effect/Schema";

import { currentSession, LinearAuthError, RELAY_ORIGIN } from "./linearAuth";

const API_URL = `${RELAY_ORIGIN}/linear/graphql`;

export type LinearStateType =
  | "triage"
  | "backlog"
  | "unstarted"
  | "started"
  | "completed"
  | "canceled";

export interface LinearState {
  readonly id: string;
  readonly name: string;
  readonly type: LinearStateType;
  readonly color: string;
  readonly position: number;
}

export interface LinearTeam {
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly states: ReadonlyArray<LinearState>;
}

export interface LinearTask {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly description: string | null;
  readonly url: string;
  readonly priority: number;
  readonly updatedAt: string;
  readonly state: Omit<LinearState, "position">;
  readonly team: { readonly id: string; readonly key: string };
  readonly project: { readonly id: string; readonly name: string; readonly color: string } | null;
}

/** A Linear project, and the T3 Code project it is linked to through one of its links. */
export interface LinearProject {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly teamIds: ReadonlyArray<string>;
  readonly t3Link: { readonly linkId: string; readonly projectId: string } | null;
}

export interface LinearWorkspace {
  readonly viewer: { readonly id: string; readonly name: string };
  readonly teams: ReadonlyArray<LinearTeam>;
  readonly projects: ReadonlyArray<LinearProject>;
}

/**
 * A T3 Code project is linked to a Linear project by a link on the Linear project whose URL
 * carries `t3-project=<project id>`. It lives in Linear, so every device and agent sees it.
 */
const T3_LINK_PARAM = "t3-project";

export function t3ProjectLinkUrl(projectId: string): string {
  return `https://app.t3.codes/?${T3_LINK_PARAM}=${encodeURIComponent(projectId)}`;
}

function readT3ProjectId(url: string): string | null {
  return URL.parse(url)?.searchParams.get(T3_LINK_PARAM) ?? null;
}

export class LinearRequestError extends Schema.TaggedError<LinearRequestError>()(
  "LinearRequestError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

async function request<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const send = async (forceRefresh: boolean) => {
    const session = await currentSession({ forceRefresh });
    return fetch(API_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${session.accessToken}`,
      },
      body: JSON.stringify({ query, variables }),
    });
  };
  let response = await send(false);
  if (response.status === 401) response = await send(true);
  if (response.status === 401)
    throw new LinearAuthError({ detail: "Sign in to Linear again.", reason: "signed-out" });
  const body = (await response.json().catch(() => null)) as {
    data?: T;
    errors?: ReadonlyArray<{ message: string }>;
  } | null;
  if (!response.ok || !body?.data) {
    throw new LinearRequestError({
      detail: body?.errors?.[0]?.message ?? "Linear didn't respond.",
    });
  }
  return body.data;
}

const TASK_FIELDS = `
  id identifier title description url priority updatedAt
  state { id name type color }
  team { id key }
  project { id name color }
`;

export async function fetchWorkspace(): Promise<LinearWorkspace> {
  // Two queries: one with every nested list would pass Linear's query complexity limit.
  const [base, projectData] = await Promise.all([
    request<{
      viewer: { id: string; name: string };
      teams: {
        nodes: Array<Omit<LinearTeam, "states"> & { states: { nodes: LinearState[] } }>;
      };
    }>(`query T3Workspace {
      viewer { id name }
      teams(first: 25) {
        nodes { id key name states(first: 25) { nodes { id name type color position } } }
      }
    }`),
    request<{
      projects: {
        nodes: Array<{
          id: string;
          name: string;
          color: string;
          teams: { nodes: Array<{ id: string }> };
          externalLinks: { nodes: Array<{ id: string; url: string }> };
        }>;
      };
    }>(`query T3Projects {
      projects(
        first: 50
        orderBy: updatedAt
        filter: { status: { type: { nin: ["completed", "canceled"] } } }
      ) {
        nodes {
          id name color
          teams(first: 5) { nodes { id } }
          externalLinks(first: 10) { nodes { id url } }
        }
      }
    }`),
  ]);
  const data = { ...base, ...projectData };
  return {
    viewer: data.viewer,
    projects: data.projects.nodes
      .map((project) => {
        const link = project.externalLinks.nodes
          .map((item) => ({ linkId: item.id, projectId: readT3ProjectId(item.url) }))
          .find((item) => item.projectId !== null);
        return {
          id: project.id,
          name: project.name,
          color: project.color,
          teamIds: project.teams.nodes.map((team) => team.id),
          t3Link: link?.projectId ? { linkId: link.linkId, projectId: link.projectId } : null,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name)),
    teams: data.teams.nodes.map((team) => ({
      ...team,
      states: [...team.states.nodes].sort((a, b) => a.position - b.position),
    })),
  };
}

/** Open issues assigned to the signed-in user, most recently updated first. */
export async function fetchMyTasks(): Promise<ReadonlyArray<LinearTask>> {
  const data = await request<{ viewer: { assignedIssues: { nodes: LinearTask[] } } }>(
    `query T3MyTasks {
      viewer {
        assignedIssues(
          first: 100
          orderBy: updatedAt
          filter: { state: { type: { nin: ["completed", "canceled"] } } }
        ) { nodes { ${TASK_FIELDS} } }
      }
    }`,
  );
  return data.viewer.assignedIssues.nodes;
}

export async function createTask(input: {
  readonly teamId: string;
  readonly projectId?: string | undefined;
  readonly assigneeId: string;
  readonly title: string;
  readonly description?: string | undefined;
}): Promise<LinearTask> {
  const data = await request<{ issueCreate: { success: boolean; issue: LinearTask | null } }>(
    `mutation T3CreateTask($input: IssueCreateInput!) {
      issueCreate(input: $input) { success issue { ${TASK_FIELDS} } }
    }`,
    { input },
  );
  if (!data.issueCreate.success || !data.issueCreate.issue) {
    throw new LinearRequestError({ detail: "Linear didn't create the task." });
  }
  return data.issueCreate.issue;
}

export async function setTaskState(taskId: string, stateId: string): Promise<LinearTask> {
  const data = await request<{ issueUpdate: { success: boolean; issue: LinearTask | null } }>(
    `mutation T3SetTaskState($id: String!, $stateId: String!) {
      issueUpdate(id: $id, input: { stateId: $stateId }) { success issue { ${TASK_FIELDS} } }
    }`,
    { id: taskId, stateId },
  );
  if (!data.issueUpdate.success || !data.issueUpdate.issue) {
    throw new LinearRequestError({ detail: "Linear didn't update the task." });
  }
  return data.issueUpdate.issue;
}

export async function addT3ProjectLink(input: {
  readonly linearProjectId: string;
  readonly t3ProjectId: string;
  readonly t3ProjectTitle: string;
}): Promise<string> {
  const data = await request<{
    entityExternalLinkCreate: { success: boolean; entityExternalLink: { id: string } | null };
  }>(
    `mutation T3LinkProject($input: EntityExternalLinkCreateInput!) {
      entityExternalLinkCreate(input: $input) { success entityExternalLink { id } }
    }`,
    {
      input: {
        projectId: input.linearProjectId,
        label: `T3 Code: ${input.t3ProjectTitle}`,
        url: t3ProjectLinkUrl(input.t3ProjectId),
      },
    },
  );
  const link = data.entityExternalLinkCreate.entityExternalLink;
  if (!data.entityExternalLinkCreate.success || !link) {
    throw new LinearRequestError({ detail: "Linear didn't save the link." });
  }
  return link.id;
}

export async function removeT3ProjectLink(linkId: string): Promise<void> {
  const data = await request<{ entityExternalLinkDelete: { success: boolean } }>(
    `mutation T3UnlinkProject($id: String!) { entityExternalLinkDelete(id: $id) { success } }`,
    { id: linkId },
  );
  if (!data.entityExternalLinkDelete.success) {
    throw new LinearRequestError({ detail: "Linear didn't remove the link." });
  }
}
