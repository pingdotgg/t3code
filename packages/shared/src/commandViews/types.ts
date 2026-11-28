import type {
  OrchestrationV2CommandSummaryChip,
  OrchestrationV2CommandViewKind,
} from "@t3tools/contracts";

/** One shell command reduced to its program and arguments, or rejected by `analyzeCommandLine`. */
export interface CommandInvocation {
  readonly program: string;
  readonly args: ReadonlyArray<string>;
  readonly asksForJson: boolean;
  /** A flag such as `--jq` or `--fields` reshapes the output, so a decoder must not read it. */
  readonly shaped: boolean;
}

export interface CommandMatch {
  readonly view: OrchestrationV2CommandViewKind;
  readonly subject?: string;
  readonly service?: string;
}

export interface GlabMergeRequestView {
  readonly view: "glab.mr.view";
  readonly iid: number;
  readonly title: string;
  readonly state: string;
  readonly draft: boolean;
  readonly sourceBranch: string | undefined;
  readonly targetBranch: string | undefined;
  readonly author: string | undefined;
  readonly webUrl: string | undefined;
  readonly mergeStatus: string | undefined;
  readonly hasConflicts: boolean;
  readonly blockingDiscussionsResolved: boolean | undefined;
  readonly pipeline:
    | { readonly id: number; readonly status: string; readonly webUrl: string | undefined }
    | undefined;
}

export interface GlabPipelineJob {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly allowFailure: boolean;
  readonly durationSeconds: number | undefined;
  readonly failureReason: string | undefined;
  readonly webUrl: string | undefined;
}

export interface GlabPipelineStage {
  readonly name: string;
  readonly jobs: ReadonlyArray<GlabPipelineJob>;
}

export interface GlabPipelineView {
  readonly view: "glab.ci.get" | "glab.ci.status";
  readonly id: number;
  readonly status: string;
  readonly ref: string | undefined;
  readonly webUrl: string | undefined;
  readonly durationSeconds: number | undefined;
  readonly finishedAt: string | undefined;
  /** In run order: earliest stage first. */
  readonly stages: ReadonlyArray<GlabPipelineStage>;
}

export interface DpPairDigestView {
  readonly view: "dp.pair.digest";
  readonly state: string | undefined;
  readonly mode: string | undefined;
  readonly flags: ReadonlyArray<string>;
  readonly spend: { readonly spentUsd: number; readonly ceilingUsd: number } | undefined;
  readonly sections: ReadonlyArray<{
    readonly name: string;
    readonly lines: ReadonlyArray<string>;
  }>;
}

interface DpInitiativePart {
  readonly id: string;
  readonly title: string;
  readonly wave: number;
  readonly status: string;
}

export interface DpInitiativeView {
  readonly view: "dp.initiative.show";
  readonly slug: string;
  readonly title: string;
  readonly closed: boolean;
  readonly parts: ReadonlyArray<DpInitiativePart>;
  readonly partCount: number;
  readonly mergedPartCount: number;
  readonly waveCount: number;
  /** The first wave not yet closed, or the last wave once all have closed; undefined with no waves. */
  readonly currentWave: number | undefined;
}

interface RecallPassage {
  readonly session: string;
  readonly ts: string;
  readonly repo: string | undefined;
  readonly branch: string | undefined;
  readonly text: string;
  readonly truncated: boolean;
}

interface RecallSession {
  readonly id: string;
  readonly hits: number;
  readonly last: string;
  readonly shown: ReadonlyArray<{ readonly snippet: string }>;
}

export type RecallView =
  | {
      readonly view: "recall.turns";
      readonly hits: number;
      readonly matchedTurns: number;
      readonly sessionsSearched: number;
      readonly passages: ReadonlyArray<RecallPassage>;
    }
  | {
      readonly view: "recall.find";
      readonly sessionsSearched: number;
      readonly sessions: ReadonlyArray<RecallSession>;
    };

export interface JiraIssueView {
  readonly view: "mcp-gateway.call";
  readonly kind: "jiraIssue";
  readonly key: string;
  readonly summary: string;
  readonly status: string;
  readonly issueType: string | undefined;
  readonly priority: string | undefined;
  readonly assignee: string | undefined;
  readonly updated: string | undefined;
  readonly url: string | undefined;
}

interface SlackSearchMessage {
  readonly channel: string | undefined;
  readonly user: string | undefined;
  readonly ts: string;
  readonly text: string;
  readonly replyCount: number | undefined;
}

export interface SlackSearchView {
  readonly view: "mcp-gateway.call";
  readonly kind: "slackSearch";
  readonly messages: ReadonlyArray<SlackSearchMessage>;
  readonly channelCount: number;
}

export type GatewayScalar = string | number | boolean | null;

export interface GatewayToolView {
  readonly view: "mcp-gateway.call";
  readonly kind: "generic";
  /** Filled in by the caller from the command line; the output does not name the tool. */
  readonly toolName?: string;
  readonly service?: string;
  readonly scalars: ReadonlyArray<{ readonly key: string; readonly value: GatewayScalar }>;
  readonly table:
    | {
        readonly key: string;
        readonly columns: ReadonlyArray<string>;
        readonly rows: ReadonlyArray<Readonly<Record<string, unknown>>>;
        readonly total: number;
      }
    | undefined;
}

export type CommandView =
  | GlabMergeRequestView
  | GlabPipelineView
  | DpPairDigestView
  | DpInitiativeView
  | RecallView
  | JiraIssueView
  | SlackSearchView
  | GatewayToolView;

/**
 * One subcommand's presentation. Methods rather than function properties keep a definition for one
 * view assignable to `CommandViewDefinition<CommandView>`; the registry only ever passes `chips` and
 * `subject` the value its own `decode` returned.
 */
export interface CommandViewDefinition<V extends CommandView = CommandView> {
  readonly program: string;
  match(invocation: CommandInvocation): CommandMatch | null;
  /** Overrides the shared JSON flag check for a CLI with its own format options. */
  acceptsOutput?(invocation: CommandInvocation): boolean;
  decode(json: unknown): V | undefined;
  chips(view: V): ReadonlyArray<OrchestrationV2CommandSummaryChip>;
  /** Fills the subject from the output when the command line named none. */
  subject?(view: V): string | undefined;
}
