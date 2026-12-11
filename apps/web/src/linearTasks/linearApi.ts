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
}

export interface LinearWorkspace {
  readonly viewer: { readonly id: string; readonly name: string };
  readonly teams: ReadonlyArray<LinearTeam>;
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
`;

export async function fetchWorkspace(): Promise<LinearWorkspace> {
  const data = await request<{
    viewer: { id: string; name: string };
    teams: {
      nodes: Array<Omit<LinearTeam, "states"> & { states: { nodes: LinearState[] } }>;
    };
  }>(`query T3Workspace {
    viewer { id name }
    teams(first: 50) {
      nodes { id key name states(first: 50) { nodes { id name type color position } } }
    }
  }`);
  return {
    viewer: data.viewer,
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
