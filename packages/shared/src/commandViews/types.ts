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

export type CommandView =
  | GlabMergeRequestView
  | GlabPipelineView
  | DpPairDigestView
  | DpInitiativeView;

/**
 * One subcommand's presentation. Methods rather than function properties keep a definition for one
 * view assignable to `CommandViewDefinition<CommandView>`; the registry only ever passes `chips` and
 * `subject` the value its own `decode` returned.
 */
export interface CommandViewDefinition<V extends CommandView = CommandView> {
  readonly program: string;
  match(invocation: CommandInvocation): CommandMatch | null;
  decode(json: unknown): V | undefined;
  chips(view: V): ReadonlyArray<OrchestrationV2CommandSummaryChip>;
  /** Fills the subject from the output when the command line named none. */
  subject?(view: V): string | undefined;
}
