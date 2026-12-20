import type {
  BranchNamingOptions,
  ChatAttachment,
  ModelSelection,
  ProjectId,
  PullRequestReviewGuide,
  TextGenerationError,
} from "@t3tools/contracts";
import type * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";

import type { TextGenerationPolicy } from "./textGenerationPolicy.ts";
import type { ChangeProducer, ThreadTitleForkSource } from "./textGenerationPrompts.ts";

export interface CommitMessageGenerationInput {
  cwd: string;
  branch: string | null;
  stagedSummary: string;
  stagedPatch: string;
  includeBranch?: boolean;
  policy?: TextGenerationPolicy | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface CommitMessageGenerationResult {
  subject: string;
  body: string;
  branch?: string | undefined;
}

export interface PrContentGenerationInput {
  cwd: string;
  baseBranch: string;
  headBranch: string;
  commitSummary: string;
  diffSummary: string;
  diffPatch: string;
  changeRequestTemplate?: string | undefined;
  threadContext?: string | undefined;
  producedBy?: ReadonlyArray<ChangeProducer> | undefined;
  policy?: TextGenerationPolicy | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface PrContentGenerationResult {
  title: string;
  body: string;
}

export interface BranchNameGenerationInput {
  naming?: BranchNamingOptions | undefined;
  cwd: string;
  message: string;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
  /** How long to wait for the model's answer once the provider is ready, not for it to start. */
  responseTimeout?: `${number} ${Duration.Unit}` | undefined;
}

export interface BranchNameGenerationResult {
  branch: string;
}

export interface ThreadTitleGenerationInput {
  linkedContext?: string | undefined;
  cwd: string;
  message: string;
  projectTitle?: string | undefined;
  previousTitle?: string | undefined;
  forkSource?: ThreadTitleForkSource | undefined;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  instructions?: string | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface ThreadTitleGenerationResult {
  title: string;
  needsRefinement?: boolean | undefined;
}

export interface ReviewGuideStackLayer {
  readonly number: number;
  readonly title: string | null;
  readonly headSha: string | null;
  readonly state: "open" | "closed" | "merged";
}

export interface ReviewGuideGenerationInput {
  /** A scratch checkout of the pull request's head. */
  cwd: string;
  /** The project folder the checkout was made from; the user's own relative paths resolve here. */
  projectCwd: string;
  number: number;
  title: string;
  description: string;
  baseBranch: string;
  baseCommit: string;
  settledReview: string;
  instructions?: string | undefined;
  stack?: ReadonlyArray<ReviewGuideStackLayer> | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export type ReviewGuideGenerationResult = Omit<
  PullRequestReviewGuide,
  "headSha" | "generatedAt" | "modelSelection"
>;

export interface TranscriptionPostProcessingInput {
  cwd: string;
  prompt: string;
  modelSelection: ModelSelection;
}

export interface TranscriptionPostProcessingResult {
  transcription: string;
}

export interface ThreadDeliveryStatusClassificationRule {
  readonly id: string;
  readonly label: string;
  readonly condition: string;
  readonly persistAcrossTurns: boolean;
}

export interface ThreadDeliveryStatusLinkedPullRequest {
  readonly repository: string;
  readonly number: number;
  readonly title?: string | undefined;
  readonly state: "open" | "closed" | "merged" | "unknown";
  readonly isDraft?: boolean | undefined;
  readonly reviewDecision?: "approved" | "changes-requested" | "review-required" | null | undefined;
  readonly checksState?: "passing" | "failing" | "pending" | null | undefined;
  readonly mergedAt?: string | null | undefined;
  readonly closedAt?: string | null | undefined;
  readonly updatedAt?: string | null | undefined;
  readonly syncedAt?: string | undefined;
}

export interface ThreadDeliveryStatusClassificationInput {
  cwd: string;
  assistantMessage: string;
  assistantMessageAt?: string | undefined;
  userMessage?: string | undefined;
  linkedPullRequests?: ReadonlyArray<ThreadDeliveryStatusLinkedPullRequest> | undefined;
  rules: ReadonlyArray<ThreadDeliveryStatusClassificationRule>;
  previousMatchedRuleIds?: ReadonlyArray<string> | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
  responseTimeout?: `${number} ${Duration.Unit}` | undefined;
}

export interface ThreadDeliveryStatusClassificationResult {
  matchedRuleIds: ReadonlyArray<string>;
}

export interface ProviderTextGeneration {
  readonly generateTranscriptionPostProcessing: (
    input: TranscriptionPostProcessingInput,
  ) => Effect.Effect<TranscriptionPostProcessingResult, TextGenerationError>;

  readonly generateCommitMessage: (
    input: CommitMessageGenerationInput,
  ) => Effect.Effect<CommitMessageGenerationResult, TextGenerationError>;

  readonly generatePrContent: (
    input: PrContentGenerationInput,
  ) => Effect.Effect<PrContentGenerationResult, TextGenerationError>;

  readonly generateBranchName: (
    input: BranchNameGenerationInput,
  ) => Effect.Effect<BranchNameGenerationResult, TextGenerationError>;

  readonly generateThreadTitle: (
    input: ThreadTitleGenerationInput,
  ) => Effect.Effect<ThreadTitleGenerationResult, TextGenerationError>;

  readonly generateReviewGuide: (
    input: ReviewGuideGenerationInput,
  ) => Effect.Effect<ReviewGuideGenerationResult, TextGenerationError>;

  readonly classifyThreadDeliveryStatus: (
    input: ThreadDeliveryStatusClassificationInput,
  ) => Effect.Effect<ThreadDeliveryStatusClassificationResult, TextGenerationError>;
}
