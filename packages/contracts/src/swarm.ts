import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  EnvironmentId,
  GitRefName,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ProviderOptionSelection } from "./model.ts";
import { OrchestratorMcpTargetOptions } from "./orchestratorMcp.ts";
import { OrchestrationV2UsageLimits } from "./orchestrationV2.ts";

const id = TrimmedNonEmptyString;
const name = Schema.String.check(
  Schema.isPattern(/^[a-z0-9_-]{1,24}$/),
  Schema.makeFilter(
    (value) => !["coordinator", "user", "everyone"].includes(value) || "Reserved swarm name",
  ),
);
const workspace = Schema.Literals(["worktree", "inherit"]);
const goal = Schema.Struct({
  summary: Schema.optional(TrimmedNonEmptyString),
  checklist: Schema.optional(
    Schema.Array(Schema.Struct({ text: TrimmedNonEmptyString, done: Schema.Boolean })),
  ),
});
const attachments = Schema.Array(
  Schema.Union([
    Schema.Struct({ commit: Schema.String.check(Schema.isPattern(/^[a-f0-9]{7,64}$/i)) }),
    Schema.Struct({ pr: Schema.String.check(Schema.isPattern(/^https?:\/\/\S+$/)) }),
    Schema.Struct({ image: TrimmedNonEmptyString }),
  ]),
);
export const Swarm = Schema.Struct({
  swarmId: id,
  projectId: ProjectId,
  coordinatorThreadId: ThreadId,
  title: TrimmedNonEmptyString,
  goal: Schema.optional(goal),
  baseBranch: GitRefName,
  baseCommit: Schema.String,
  status: Schema.Literals(["active", "settled"]),
  createdAt: IsoDateTime,
  settledAt: Schema.NullOr(IsoDateTime),
  stallTimeoutSeconds: NonNegativeInt,
});
export type Swarm = typeof Swarm.Type;
export const SwarmTokens = Schema.Struct({
  input: NonNegativeInt,
  output: NonNegativeInt,
  total: NonNegativeInt,
  status: Schema.Literals(["complete", "partial", "unavailable"]),
});
export type SwarmTokens = typeof SwarmTokens.Type;
export const SwarmPeer = Schema.Struct({
  swarmId: id,
  name,
  threadId: ThreadId,
  brief: TrimmedNonEmptyString,
  spawnedBy: Schema.String,
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
  options: Schema.Array(ProviderOptionSelection),
  environmentId: EnvironmentId,
  workspaceMode: workspace,
  worktreePath: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  state: Schema.Literals(["working", "waiting", "error", "killed"]),
  lastError: Schema.NullOr(Schema.String),
  lastReadSeq: NonNegativeInt,
  joinedAt: IsoDateTime,
  killedAt: Schema.NullOr(IsoDateTime),
  tokens: SwarmTokens,
  quota: Schema.NullOr(OrchestrationV2UsageLimits),
});
export type SwarmPeer = typeof SwarmPeer.Type;
/** A swarm with who is in it, so a client can keep the agents under their coordinator's thread. */
export const SwarmSummary = Schema.Struct({
  ...Swarm.fields,
  peers: Schema.Array(
    Schema.Struct({
      name: SwarmPeer.fields.name,
      threadId: ThreadId,
      environmentId: EnvironmentId,
      state: SwarmPeer.fields.state,
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type SwarmSummary = typeof SwarmSummary.Type;
// Older rows record references but have no explicit delivery lists.
const recipients = Schema.optional(Schema.Array(Schema.String)).pipe(
  Schema.withDecodingDefault(Effect.succeed([])),
);
export const SwarmMessage = Schema.Struct({
  id,
  swarmId: id,
  seq: PositiveInt,
  author: Schema.String,
  mentions: Schema.Array(Schema.String),
  wake: recipients,
  steer: recipients,
  kind: Schema.Literals(["message", "system", "error"]),
  text: Schema.String,
  attachments: Schema.optional(attachments),
  createdAt: IsoDateTime,
});
export type SwarmMessage = typeof SwarmMessage.Type;
export const SwarmPost = Schema.Struct({
  swarmId: id,
  text: TrimmedNonEmptyString,
  wake: Schema.optional(
    Schema.Array(TrimmedNonEmptyString).annotate({
      description:
        "Peer names, coordinator or everyone, with or without @. Idle recipients start now. Busy recipients receive the message after their turn.",
    }),
  ),
  steer: Schema.optional(
    Schema.Array(TrimmedNonEmptyString).annotate({
      description:
        "Same targets as wake. Idle recipients start now. Busy recipients receive the message between tool calls. Takes precedence over wake.",
    }),
  ),
  attachments: Schema.optional(
    attachments.annotate({ description: "Commit SHAs, PR URLs or image paths." }),
  ),
});
export type SwarmPost = typeof SwarmPost.Type;
export const SwarmRead = Schema.Struct({
  swarmId: id,
  afterSeq: Schema.optional(
    NonNegativeInt.annotate({ description: "Exclusive cursor. Defaults to your last read." }),
  ),
  limit: Schema.optional(PositiveInt.annotate({ description: "Messages per page. Default 50." })),
});
export type SwarmRead = typeof SwarmRead.Type;
export const SwarmPage = Schema.Struct({
  messages: Schema.Array(SwarmMessage),
  nextSeq: NonNegativeInt,
  hasMore: Schema.Boolean,
});
export const SwarmManage = Schema.Struct({
  action: Schema.Literals(["create", "add", "status", "kill", "settle", "configure"]),
  swarmId: Schema.optional(id).annotate({ description: "Required except on create." }),
  title: Schema.optional(TrimmedNonEmptyString).annotate({ description: "Required on create." }),
  goal: Schema.optional(goal),
  baseBranch: Schema.optional(GitRefName).annotate({
    description: "Create base. Defaults to the coordinator branch at creation.",
  }),
  stallTimeoutSeconds: Schema.optional(
    NonNegativeInt.annotate({
      description:
        "Create or configure. Warn after 600 seconds by default. 0 disables stall alerts.",
    }),
  ),
  name: Schema.optional(name).annotate({
    description:
      "Add or kill. 1-24 lowercase letters, digits, - or _. coordinator, user and everyone are reserved.",
  }),
  brief: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "Initial task, required on add.",
  }),
  target: Schema.optional(
    Schema.Struct({
      providerInstanceId: Schema.optional(ProviderInstanceId),
      model: Schema.optional(TrimmedNonEmptyString),
      options: Schema.optional(OrchestratorMcpTargetOptions),
      environmentId: Schema.optional(EnvironmentId),
      projectId: Schema.optional(ProjectId),
    }).annotate({
      description:
        "Add on this account and machine. Defaults to the caller. A different account requires model. projectId selects a linked project.",
    }),
  ),
  workspace: Schema.optional(
    workspace.annotate({ description: "Add in a new worktree (default) or share a checkout." }),
  ),
  inheritFrom: Schema.optional(name).annotate({
    description: "Peer whose checkout to share instead of the coordinator's.",
  }),
  force: Schema.optional(
    Schema.Boolean.annotate({
      description: "Settle despite stranded work. Deletes dirty worktrees. Default false.",
    }),
  ),
});
export type SwarmManage = typeof SwarmManage.Type;
export const SwarmStranded = Schema.Struct({
  name: Schema.String,
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  dirty: Schema.Boolean,
  unmerged: Schema.Boolean,
  working: Schema.Boolean,
});
export type SwarmStranded = typeof SwarmStranded.Type;
export const SwarmDetails = Schema.Struct({
  swarm: Swarm,
  peers: Schema.Array(SwarmPeer),
  tokens: SwarmTokens,
  latestSeq: NonNegativeInt,
  stranded: Schema.optional(Schema.Array(SwarmStranded)),
  notice: Schema.optional(Schema.String),
});
export type SwarmDetails = typeof SwarmDetails.Type;
export const SwarmControl = Schema.Struct({
  swarmId: id,
  action: Schema.Literals(["kill", "settle", "configure"]),
  name: Schema.optional(name),
  force: Schema.optional(Schema.Boolean),
  stallTimeoutSeconds: Schema.optional(NonNegativeInt),
});
