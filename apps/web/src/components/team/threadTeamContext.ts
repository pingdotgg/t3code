import {
  canCurrentMemberLeaveThreadNote,
  canCurrentMemberResolveThreadNotes,
  EMPTY_TEAM_ENVIRONMENT_STATE,
  resolveOwningTeamEnvironment,
  resolveProjectTeamAssignment,
  resolveTeamThreadAcceptedNotes,
  resolveTeamThreadEnvironmentAccessForClient,
  resolveTeamThreadNotes,
  resolveTeamThreadPendingNotes,
  TEAM_THREAD_ENV_ACCESS_ALLOWED,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import type {
  EnvironmentId,
  ProjectId,
  RepositoryIdentity,
  ThreadId,
  TeamThreadNote,
} from "@t3tools/contracts";
import type { ResolvedThreadTeamContext } from "~/state/team";

const EMPTY_NOTES: ReadonlyArray<TeamThreadNote> = [];

export function resolveThreadTeamContext(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly project:
    | {
        readonly id: ProjectId;
        readonly environmentId: EnvironmentId;
        readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
      }
    | null
    | undefined;
  readonly teamStates: ReadonlyMap<EnvironmentId, TeamEnvironmentState>;
}): ResolvedThreadTeamContext {
  const teamStates = input.teamStates;
  const owning = resolveOwningTeamEnvironment(input);
  const directState = owning?.teamState ?? null;
  if (owning !== null && directState !== null && directState.team !== null) {
    const envAccess = resolveTeamThreadEnvironmentAccessForClient({
      teamState: directState,
      threadId: input.threadId,
      viewingOnLocalExecutionEnvironment: false,
    });
    const notes = resolveTeamThreadNotes({ teamState: directState, threadId: input.threadId });
    return {
      teamEnvironmentId: owning.teamEnvironmentId,
      teamState: directState,
      isViewingOnLocalExecutionEnvironment: false,
      envAccess,
      canLeaveNote: canCurrentMemberLeaveThreadNote({
        teamState: directState,
        threadId: input.threadId,
      }),
      canResolveNotes: canCurrentMemberResolveThreadNotes({
        teamState: directState,
        threadId: input.threadId,
        viewingOnLocalExecutionEnvironment: false,
      }),
      notes,
      pendingNotes: resolveTeamThreadPendingNotes({
        teamState: directState,
        threadId: input.threadId,
      }),
      acceptedNotes: resolveTeamThreadAcceptedNotes({
        teamState: directState,
        threadId: input.threadId,
      }),
    };
  }
  const assignment = resolveProjectTeamAssignment({ project: input.project, teamStates });
  if (assignment !== null) {
    const envAccess = resolveTeamThreadEnvironmentAccessForClient({
      teamState: assignment.teamState,
      threadId: input.threadId,
      viewingOnLocalExecutionEnvironment: true,
    });
    const notes = resolveTeamThreadNotes({
      teamState: assignment.teamState,
      threadId: input.threadId,
    });
    return {
      teamEnvironmentId: assignment.teamEnvironmentId,
      teamState: assignment.teamState,
      isViewingOnLocalExecutionEnvironment: true,
      envAccess,
      canLeaveNote: false,
      canResolveNotes: canCurrentMemberResolveThreadNotes({
        teamState: assignment.teamState,
        threadId: input.threadId,
        viewingOnLocalExecutionEnvironment: true,
      }),
      notes,
      pendingNotes: resolveTeamThreadPendingNotes({
        teamState: assignment.teamState,
        threadId: input.threadId,
      }),
      acceptedNotes: resolveTeamThreadAcceptedNotes({
        teamState: assignment.teamState,
        threadId: input.threadId,
      }),
    };
  }
  return {
    teamEnvironmentId: null,
    teamState: EMPTY_TEAM_ENVIRONMENT_STATE,
    isViewingOnLocalExecutionEnvironment: false,
    envAccess: TEAM_THREAD_ENV_ACCESS_ALLOWED,
    canLeaveNote: false,
    canResolveNotes: false,
    notes: EMPTY_NOTES,
    pendingNotes: EMPTY_NOTES,
    acceptedNotes: EMPTY_NOTES,
  };
}
